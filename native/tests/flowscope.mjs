// The npm package is a separate WebAssembly build of the FlowScope release
// that the native app links. Use it as the reference for editor fixtures. The
// web client pins its own version in the root manifest.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const version = '0.10.0';
const digest = '20c9b53d4896b7c8ddb6694146de0554b118d75a6df51bfe7faeceb80bf92edb';
const url =
  'https://registry.npmjs.org/@pondpilot/flowscope-core/-/flowscope-core-' + version + '.tgz';
const native = fileURLToPath(new URL('..', import.meta.url));

export async function flowscope() {
  const manifest = readFileSync(join(native, 'app/package.blood'), 'utf8');
  assert.match(
    manifest,
    new RegExp('flowscope\\.git", tag: "v' + version.replaceAll('.', '\\.') + '"'),
    'The app and its reference use different FlowScope releases',
  );
  const cache = process.env.POND_PACKAGE_CACHE ?? join(native, '.blood/cache');
  const archive = join(cache, 'flowscope-core-' + version + '.tgz');
  mkdirSync(cache, { recursive: true });
  if (!existsSync(archive)) {
    const response = await fetch(url);
    assert(response.ok, 'Could not download ' + url);
    writeFileSync(archive + '.' + process.pid, Buffer.from(await response.arrayBuffer()));
    renameSync(archive + '.' + process.pid, archive);
  }
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  assert.equal(actual, digest, 'Remove the damaged ' + archive);
  const dir = join(cache, 'flowscope-core-' + version);
  if (!existsSync(join(dir, 'package/package.json'))) {
    const stage = dir + '.' + process.pid;
    mkdirSync(stage);
    execFileSync('tar', ['-xzf', archive, '-C', stage]);
    rmSync(dir, { recursive: true, force: true });
    renameSync(stage, dir);
  }
  const file = (path) => pathToFileURL(join(dir, 'package', path));
  const engine = await import(file('wasm/flowscope_wasm.js'));
  engine.initSync({ module: readFileSync(file('wasm/flowscope_wasm_bg.wasm')) });
  assert.equal(engine.get_version(), version);
  const { applyEdits } = await import(file('dist/types.js'));
  return { engine, applyEdits };
}
