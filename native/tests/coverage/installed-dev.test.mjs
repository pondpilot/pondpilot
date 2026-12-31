import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inputs, payloadDigest, procedureDigest, suites } from '../installed-dev.mjs';
import { root } from './source.mjs';

const read = (path) => readFileSync(join(root, 'native/tests', path));
// Digest every suite as though one file had been edited.
const affected = (edited) =>
  suites
    .filter(
      (config) =>
        procedureDigest(config) !==
        procedureDigest(config, (path) =>
          path === edited ? Buffer.concat([read(path), Buffer.from('\n')]) : read(path),
        ),
    )
    .map((config) => config.key)
    .sort();
const every = suites.map((config) => config.key).sort();

test('a shared harness edit invalidates every suite', () => {
  for (const path of [
    'package.sh',
    'installed.sh',
    'workspace.py',
    'installed.py',
    'remote.py',
    'installed-dev.mjs',
    'coverage/source.mjs',
    'coverage/installed_evidence.py',
  ])
    assert.deepEqual(affected(path), every, path);
});

test('suite edits reach each suite that uses the file', () => {
  assert.deepEqual(affected('coverage/installed_remote.py'), ['remote']);
  assert.deepEqual(affected('coverage/editor-display-installed.mjs'), ['editor']);
  assert.deepEqual(affected('workspace-crash.c'), ['workspace']);
  assert.deepEqual(affected('coverage/installed_sources.py'), [
    'access',
    'library',
    'navigation',
    'sources',
  ]);
  assert.deepEqual(affected('coverage/installed_clipboard.py'), ['clipboard', 'editor']);
  assert.deepEqual(affected('remote.c'), []);
  assert.deepEqual(affected('coverage/remote-installed.test.mjs'), []);
});

test('every file placed in the installed sandbox belongs to a suite', () => {
  const reached = new Set(suites.flatMap(inputs));
  const script = read('package.sh').toString('utf8');
  const names = new Set(script.match(/[\w-]+\.(?:py|c|tsv)\b/g));
  // Lifecycle has its own recipe. picker.c is read from the package, and
  // access_sources.py and its siblings are renamed copies.
  for (const name of names) {
    if (/^(?:lifecycle\.py|picker\.c|\w+_sources\.py)$/.test(name)) continue;
    assert.ok(reached.has(name) || reached.has('coverage/' + name), 'Untracked input ' + name);
  }
  for (const config of suites) assert.ok(inputs(config).includes(config.source.slice(13)));
});

test('only the version and bundled source are left out of the payload', () => {
  const manifest = (binary, source, extra = '') =>
    `${binary}  ./bin/pondpilot\n${source}  ./share/doc/pondpilot/native-source.tar.gz\n${source}  ./VERSION\n${extra}`;
  assert.equal(payloadDigest(manifest('a', 'b')), payloadDigest(manifest('a', 'c')));
  assert.notEqual(payloadDigest(manifest('a', 'b')), payloadDigest(manifest('d', 'b')));
  assert.notEqual(
    payloadDigest(manifest('a', 'b')),
    payloadDigest(manifest('a', 'b', 'e  ./lib/libduckdb.so\n')),
  );
  assert.throws(() => payloadDigest('a  ./bin/pondpilot\n'));
});
