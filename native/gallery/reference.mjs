// node native/gallery/reference.mjs --out DIR [--scenes start,results] [--widths 850] [--themes dark]
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { buildApp, launch, openApp, root } from './web-browser.mjs';
import { sha256 } from '../tests/coverage/source.mjs';
import { webDigest } from './web-digest.mjs';
import { workflow } from './web-scenes.mjs';
import manifest from './web.json' with { type: 'json' };

const viewports = { 1440: 900, 1180: 768, 850: 550 };
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    scenes: { type: 'string' },
    widths: { type: 'string' },
    themes: { type: 'string' },
  },
});
assert(values.out, 'Provide --out DIR for the gallery captures');
const out = resolve(values.out);
function subset(input, all) {
  const selected = input?.split(',') ?? all;
  for (const item of selected) assert(all.includes(item), 'Unknown gallery selection ' + item);
  return [...new Set(selected)];
}
const scenes = subset(values.scenes, Object.keys(manifest));
const widths = subset(values.widths, Object.keys(viewports)).map(Number);
const themes = subset(values.themes, ['light', 'dark']);

// The grid, chart toolbar and dialogs can extend past a scroll port. Record their visible
// bounds in CSS pixels. Keep the DOM role/label separate from the cross-platform alias.
async function inspect(element, { role, label }) {
  const { document, getComputedStyle, IntersectionObserver } = globalThis;
  const rect = element.getBoundingClientRect();
  // A fixed menu can be inside a scrolling tree without being clipped by that tree.
  const { left, right, top, bottom } = await new Promise((done) => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      done(entry.intersectionRect);
    });
    observer.observe(element);
  });
  const control = element.control ?? element;
  const text = (element.innerText ?? element.textContent ?? '').replace(/\s+/g, ' ').trim();
  const rawRole =
    control.getAttribute('role') ??
    {
      BUTTON: 'button',
      INPUT: control.type === 'radio' ? 'radio' : 'textbox',
      TEXTAREA: 'textbox',
      TABLE: 'table',
      H1: 'heading',
      H2: 'heading',
      H3: 'heading',
      H4: 'heading',
      P: 'paragraph',
    }[control.tagName] ??
    'generic';
  const rawLabel =
    control.getAttribute('aria-label') ||
    control.title ||
    control.labels?.[0]?.innerText ||
    control.placeholder ||
    (text.length <= 120 ? text : '');
  const flag = (name) => control.getAttribute('aria-' + name) === 'true';
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right) - Math.round(left),
    height: Math.round(bottom) - Math.round(top),
    role: role ?? rawRole,
    label: label ?? rawLabel,
    rawRole,
    rawLabel,
    focused: control.contains(document.activeElement),
    disabled: control.matches(':disabled') || flag('disabled'),
    checked:
      control.matches(':checked') || flag('checked') || !!control.querySelector('input:checked'),
    selected:
      flag('selected') ||
      control.getAttribute('data-selected') === 'true' ||
      (role === 'row' && getComputedStyle(element).outlineStyle === 'solid'),
    invalid: control.matches(':invalid') || flag('invalid'),
    radius: Math.min(
      parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0,
      rect.width / 2,
      rect.height / 2,
    ),
  };
}

// Wait for consecutive identical full frames. This includes React Flow layout, Recharts'
// JS-driven paths, Monaco sizing and portal animations, which don't share a CSS duration.
async function stableFrame(page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => globalThis.document.fonts.ready);
  let previous;
  for (let attempt = 0; attempt < 50; attempt++) {
    await page.evaluate(() => {
      const frame = globalThis.requestAnimationFrame;
      return new Promise((done) => frame(() => frame(done)));
    });
    const png = await page.screenshot({ scale: 'css', animations: 'disabled', caret: 'hide' });
    if (previous?.equals(png)) return png;
    previous = png;
  }
  throw new Error('React frame did not stabilize');
}

async function capture(browser, assets, screen, scene) {
  const contract = manifest[scene];
  const { page, context, errors } = await openApp(browser, assets, screen, scene === 'onboarding');
  try {
    const { actions, read } = workflow(page);
    const trace = [];
    for (const action of contract.trace) {
      assert(Object.hasOwn(actions, action), 'Unknown reference action ' + action);
      await actions[action]();
      trace.push(action);
    }
    const { targets, evidence = {} } = await read(scene);
    assert.deepEqual(evidence, contract.evidence, 'React evidence differs in ' + scene);
    assert.deepEqual(Object.keys(targets).sort(), [...contract.controls].sort());
    for (const { locator } of Object.values(targets)) await locator.waitFor();
    const png = await stableFrame(page);
    assert.equal(png.readUInt32BE(16), screen.width);
    assert.equal(png.readUInt32BE(20), screen.height);
    const controls = {};
    for (const [key, { locator, ...aliases }] of Object.entries(targets)) {
      const control = await locator.evaluate(inspect, aliases);
      assert(control.width > 0 && control.height > 0, scene + '/' + key + ' is clipped');
      assert(control.label, scene + '/' + key + ' has no label');
      controls[key] = control;
    }
    if (errors.length) throw new Error('Unexpected page or resource error');
    const stem = [scene, screen.width, screen.theme].join('-');
    const data = { scene, ...screen, trace, controls, evidence };
    await writeFile(join(out, stem + '.png'), png);
    await writeFile(join(out, stem + '.json'), JSON.stringify(data, null, 2) + '\n');
    console.log('React ' + stem);
  } catch (error) {
    const cause = errors.length ? new AggregateError([...errors, error], error.message) : error;
    throw new Error([scene, screen.width, screen.theme].join('-'), { cause });
  } finally {
    await context.close();
  }
}

process.chdir(root);
await mkdir(out, { recursive: true });
assert.equal((await readdir(out)).length, 0, 'Choose an empty directory for a fresh React capture');
const sources = webDigest();
const assets = await buildApp();
const browser = await launch();
try {
  const work = widths.flatMap((width) =>
    themes.flatMap((theme) =>
      scenes.map(
        (scene) => () =>
          capture(browser, assets, { width, height: viewports[width], theme }, scene),
      ),
    ),
  );
  // Bound simultaneous DuckDB WASM instances irrespective of host CPU count.
  const failures = [];
  async function run() {
    while (work.length) {
      const next = work.shift();
      try {
        await next();
      } catch (error) {
        console.error(error);
        failures.push(error.message);
      }
    }
  }
  await Promise.all([run(), run(), run()]);
  if (failures.length) throw new Error('Failed to capture ' + failures.join(', '));
} finally {
  await browser.close();
}

assert.equal(
  webDigest(),
  sources,
  'React sources changed during capture. Repeat in a fresh directory.',
);
const files = {};
for (const name of (await readdir(out)).sort()) {
  files[name] = sha256(await readFile(join(out, name)));
}
assert.equal(Object.keys(files).length, scenes.length * widths.length * themes.length * 2);
await writeFile(join(out, 'capture.json'), JSON.stringify({ sources, files }, null, 2) + '\n');
