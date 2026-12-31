// Host-only interop check. Load the web decoder and the SQL file importer from
// the checkout into an empty script store in a separate Node process.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import JSZip from 'jszip';
import ts from 'typescript';
import { createStore } from 'zustand/vanilla';
import { check, read, root } from './source.mjs';

const source = join(root, 'src');
const controller = 'src/controllers/file-system/file-system-controller.ts';
const code = ts.createSourceFile(controller, read(controller), ts.ScriptTarget.Latest, true);
const importer = code.statements.find(
  (s) =>
    ts.isVariableStatement(s) &&
    s.declarationList.declarations.some(
      (d) => d.name.getText(code) === 'importSQLFilesAndCreateScripts',
    ),
);
check(importer, 'Web SQL file importer not found');
const exporterPath = 'src/controllers/export-data.ts';
const exportCode = ts.createSourceFile(
  exporterPath,
  read(exporterPath),
  ts.ScriptTarget.Latest,
  true,
);
const exporter = exportCode.statements.find(
  (s) => ts.isFunctionDeclaration(s) && s.name?.text === 'exportSQLScripts',
);
check(exporter, 'Web query exporter not found');
const bundle = buildSync({
  stdin: {
    contents: [
      "import { makeSQLScriptId } from './utils/sql-script.ts';",
      "import { getLanguageFromFileName, getScriptFileName } from './utils/script-language.ts';",
      "export { decodeBase64ToScript } from './utils/script-sharing.ts';",
      importer.getText(code),
      exporter.getText(exportCode),
    ].join('\n'),
    loader: 'ts',
    resolveDir: source,
  },
  alias: { '@models': join(source, 'models'), '@utils': join(source, 'utils') },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const store = createStore(() => ({ sqlScripts: new Map() }));
const entry = { exports: {} };
// This is the same in-memory path used before the web workspace has an
// IndexedDB connection. Only the trusted, source-pinned TypeScript is bundled.
const loader = new Function(
  'module',
  'require',
  'useAppStore',
  'JSZip',
  bundle.outputFiles[0].text,
);
loader(entry, createRequire(import.meta.url), store, JSZip);
const web = entry.exports;
const request = JSON.parse(readFileSync(0, 'utf8'));
const shared = (request.links ?? []).map((link) => {
  const uri = new URL(link);
  check(
    uri.origin === 'https://app.pondpilot.io' &&
      /^\/shared-script\/[\w-]+$/.test(uri.pathname) &&
      !uri.search &&
      !uri.hash,
    'Unexpected shared query URL',
  );
  return web.decodeBase64ToScript(uri.pathname.split('/')[2]);
});
const files = [];
if (request.archive) {
  const zip = await JSZip.loadAsync(Buffer.from(request.archive, 'base64'), { checkCRC32: true });
  for (const [name, member] of Object.entries(zip.files)) {
    check(
      !member.dir && name === member.unsafeOriginalName && /^[^/\\]+\.sql$/.test(name),
      'Unexpected or unsafe ZIP entry',
    );
    files.push(new File([await member.async('uint8array')], name));
  }
}
for (const { name, bytes } of request.files ?? [])
  files.push(new File([Buffer.from(bytes, 'base64')], name));
await web.importSQLFilesAndCreateScripts(
  files.map((file) => ({ name: file.name, getFile: async () => file })),
);
const scripts = [...store.getState().sqlScripts.values()].map(({ name, content }) => ({
  name,
  content,
}));
let archive;
if (request.export) {
  const blob = await web.exportSQLScripts();
  check(blob instanceof Blob && blob.size > 0, 'Web export returned no SQL archive');
  archive = Buffer.from(await blob.arrayBuffer()).toString('base64');
}
process.stdout.write(JSON.stringify({ scripts, shared, archive }));
