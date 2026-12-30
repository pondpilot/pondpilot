// Run from native/ after just setup. No web server or browser storage is used.
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import JSZip from 'jszip';

const native = resolve(import.meta.dirname, '..');
const source = resolve(native, '../src');
const origin = 'https://app.pondpilot.io';
const examples = [
  { name: 'query', content: "SELECT 'hello' as greeting, 42 as answer;" },
  { name: 'query_1', content: '' },
  { name: 'CrLf 2025', content: 'SELECT 1;\r\nSELECT 2;\r\n' },
  { name: '鴨 🦆', content: "-- 한글\r\nSELECT '°℃🦆' AS 測試;\n-- café\r\n" },
  { name: 'part.sql', content: "SELECT '100% / ? & + =';\n" },
  { name: 'With tabs', content: "SELECT\t'\\n', '\"', '\\', '$';\n" },
  { name: 'long', content: '-- x🦆\n'.repeat(1000) + 'SELECT 1;' },
];

// Use the controller verbatim with the fixtures as its input store. The
// single-file exporter sends a Blob to a browser anchor, captured locally.
const store = { sqlScripts: new Map(examples.map((s, i) => [i, s])) };
const bundle = await build({
  stdin: {
    contents: [
      'export { createShareableScriptUrl, decodeBase64ToScript } from "./utils/script-sharing.ts";',
      'export { exportSingleScript } from "./utils/script-export.ts";',
      'export { exportSQLScripts } from "./controllers/export-data.ts";',
    ].join('\n'),
    resolveDir: source,
  },
  alias: { '@models': join(source, 'models'), '@utils': join(source, 'utils') },
  plugins: [
    {
      name: 'script-input',
      setup(context) {
        context.onResolve({ filter: /^\.\.\/store\/app-store$/ }, () => ({
          path: 'store',
          namespace: 'inputs',
        }));
        context.onLoad({ filter: /.*/, namespace: 'inputs' }, () => ({
          contents: 'export const useAppStore = {getState: () => store};',
        }));
      },
    },
  ],
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  bundle: true,
  write: false,
});
const entry = { exports: {} };
let download;
const document = {
  createElement(tag) {
    assert.equal(tag, 'a');
    return {
      style: {},
      click() {
        download = { name: this.download, blob: resolveObjectURL(this.href) };
      },
    };
  },
  body: { appendChild() {}, removeChild() {} },
};
const loader = new Function(
  'module',
  'require',
  'store',
  'window',
  'document',
  bundle.outputFiles[0].text,
);
loader(entry, createRequire(import.meta.url), store, { location: { origin } }, document);
const web = entry.exports;

const folder = mkdtempSync(join(process.env.TMPDIR || join(native, '.blood'), 'scripts-web-'));
const read = (name) => readFileSync(join(folder, name));
const write = (name, data) => writeFileSync(join(folder, name), data);

try {
  const data = [];
  for (const script of examples) {
    download = null;
    web.exportSingleScript(script);
    assert.equal(await download.blob.text(), script.content);
    const link = web.createShareableScriptUrl(script);
    const old = btoa(encodeURIComponent(JSON.stringify(script)));
    const legacy = origin + '/shared-script/' + encodeURIComponent(old);
    data.push({ ...script, link, legacy, filename: download.name });
    write(download.name, Buffer.from(await download.blob.arrayBuffer()));
  }
  write('web.json', JSON.stringify(data));
  const archive = await web.exportSQLScripts();
  assert(archive);
  write('web.zip', Buffer.from(await archive.arrayBuffer()));

  const wrapper = join(native, 'cc.sh');
  const compiler = join(process.env.HOME, '.local/bin/blood-ui-cc');
  const defaultCC = existsSync(compiler) ? compiler : 'clang';
  const env = {
    ...process.env,
    POND_SCRIPT_FIXTURES: folder,
    BLOOD_CC: wrapper,
    POND_CC:
      process.env.POND_CC ||
      (process.env.BLOOD_CC !== wrapper && process.env.BLOOD_CC) ||
      defaultCC,
  };
  execFileSync('blood', ['test', 'app/', '-k', 'script web interoperability', '--show-output'], {
    env,
    cwd: native,
    stdio: 'inherit',
  });
  const links = JSON.parse(read('native.json'));
  const zip = await JSZip.loadAsync(read('native.zip'), { checkCRC32: true });
  assert.equal(links.length, examples.length);
  assert.equal(Object.keys(zip.files).length, examples.length);
  for (const [i, script] of examples.entries()) {
    const link = new URL(links[i]);
    assert.equal(link.origin, origin);
    assert.match(link.pathname, /^\/shared-script\/[\w-]+$/);
    assert.deepEqual(web.decodeBase64ToScript(link.pathname.split('/')[2]), script);
    const file = data[i].filename;
    assert.equal(await new File([read('native-' + file)], file).text(), script.content);
    assert.equal(await zip.file(file).async('string'), script.content);
  }
  console.log(
    'Verified ' + links.length + ' scripts in both directions via links, SQL files and ZIP.',
  );
} finally {
  rmSync(folder, { recursive: true, force: true });
}
