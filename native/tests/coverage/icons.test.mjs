import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate, output, strokes } from '../../packaging/icons.mjs';
import { read } from './source.mjs';

test('native icons are the ones of the Tabler version that the web app uses', async () => {
  assert.equal(readFileSync(output, 'utf8'), await generate(), 'Run node packaging/icons.mjs');
  const { version } = JSON.parse(read('node_modules/@tabler/icons-react/package.json'));
  assert.match(read('native/packaging/COMPONENTS.tsv'), new RegExp(`^Tabler Icons\\t${version}\\tMIT`, 'm'));
  assert.ok(read('native/packaging/notices.sources').includes(`/tabler-icons/v${version}/LICENSE`));
});

test('icon paths keep their lines, arcs, curves and dots', () => {
  assert.deepEqual(strokes(['M4 6h8v2l-3 1z']).lines, [
    [
      [4, 6],
      [12, 6],
      [12, 8],
      [9, 9],
      [4, 6],
    ],
  ]);
  const half = strokes(['M3 12a9 9 0 0 1 18 0']).curves;
  assert.equal(half.length, 4);
  assert.deepEqual(half.at(-1).slice(-2).map(Math.round), [21, 12]);
  // Through the top, as the sweep flag asks for.
  assert.deepEqual(half[1].slice(-2).map(Math.round), [12, 3]);
  // Flags may touch the number that follows them.
  assert.deepEqual(strokes(['M3 12a9 9 0 0118 0']).curves, half);
  assert.equal(strokes(['M0 0c0 4 4 8 8 8s8 -4 8 -8']).curves.length, 4);
  const [[from, to]] = strokes(['M12 16v.01']).lines;
  assert.ok(to[0] - from[0] > 0.2);
  assert.throws(() => strokes(['M0 0q1 1 2 2']), /Unsupported SVG command/);
});
