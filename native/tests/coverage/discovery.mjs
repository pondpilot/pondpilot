import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { check, files, plan, read, root, sameSet, short, unique } from './source.mjs';

const prefix = 'tests/integration/';
const excluded = (file) => file.startsWith('ai-assistant/');

export function listTests() {
  // Listing expands loops, projects and suite names. It never launches a browser.
  const report = execFileSync(
    process.execPath,
    ['node_modules/@playwright/test/cli.js', 'test', '--list', '--reporter=json'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 << 20,
      env: { ...process.env, RUN_QUACK_E2E: 'false' },
    },
  );
  return JSON.parse(report);
}

export function owners(text = read(plan)) {
  const result = new Map();
  for (const line of text.split('\n').filter((line) => /^\| \d+/.test(line))) {
    const [, task, , specs] = line.split('|');
    for (const [, name] of specs.matchAll(/\x60([^\x60]+)\x60/g)) {
      const file = name + '.spec.ts';
      check(!result.has(file), 'Duplicate plan entry ' + file);
      result.set(file, task.replace(/\s/g, ''));
    }
  }
  check(result.size > 0, 'No reference coverage index in ' + plan);
  return result;
}

// --list reports expectedStatus=passed for a skip inside the test function.
// Resolve the declaration by source location, including template-generated tests.
export function declarations(path, source) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const result = new Map();
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'test') {
      const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      let skipped = false;
      function body(child) {
        if (
          ts.isCallExpression(child) &&
          /^test\.(skip|fixme)$/.test(child.expression.getText(tree))
        ) {
          skipped = true;
        }
        ts.forEachChild(child, body);
      }
      ts.forEachChild(node, body);
      result.set(line + 1 + ':' + (character + 1), {
        skipped,
        generated: !ts.isStringLiteralLike(node.arguments[0]),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return result;
}

export function discover(report, ownership = owners(), readSource = read) {
  check(
    report?.errors?.length === 0 && Array.isArray(report.suites) && report.suites.length,
    'Missing or failed Playwright discovery ' + JSON.stringify(report?.errors),
  );
  const index = new Map();
  const found = new Set();
  const rows = [];
  function visit(suite, trail) {
    for (const spec of suite.specs ?? []) {
      if (excluded(spec.file)) continue;
      const task = ownership.get(spec.file);
      check(task, 'Unmapped Playwright spec ' + spec.file);
      const source = prefix + spec.file;
      if (!index.has(source)) index.set(source, declarations(source, readSource(source)));
      const at = spec.line + ':' + spec.column;
      // Imported Playwright test() maps to the opening parenthesis. Merged
      // fixtures map to the start of the same identifier.
      const declaration =
        index.get(source).get(at) ??
        index.get(source).get(spec.line + ':' + (spec.column - 'test'.length));
      check(declaration, 'Unrecognized Playwright declaration at ' + source + ':' + at);
      check(
        spec.title?.trim() &&
          spec.tests?.length &&
          spec.tests.every((test) => ['passed', 'skipped'].includes(test.expectedStatus)),
        'Unexpected test metadata ' + spec.file,
      );
      const behavior = [...trail, spec.title].join(' / ');
      const origin = declaration.skipped
        ? 'runtime-skip'
        : spec.tests.some((test) => test.expectedStatus === 'skipped')
          ? 'conditional-skip'
          : declaration.generated
            ? 'generated'
            : 'spec';
      found.add(spec.file);
      rows.push({ id: short(spec.file + '\n' + behavior), task, source, behavior, origin });
    }
    for (const child of suite.suites ?? []) visit(child, [...trail, child.title]);
  }
  for (const suite of report.suites) visit(suite, []);
  sameSet(found, new Set(ownership.keys()), 'Playwright discovery');
  return unique(rows, 'id', 'Playwright ID');
}

export function checkDiscovery(discovered, reviewed, tree) {
  const catalog = unique(reviewed, 'id', 'reviewed case');
  for (const row of reviewed) {
    check(tree.get(row.source)?.slice(0, 16) === row.digest, 'Stale web source ' + row.source);
    if (row.origin === 'contract') {
      check(
        row.source.startsWith('src/') && row.id === short(row.source + '\n' + row.behavior),
        'Invalid feature contract ' + row.id,
      );
      catalog.delete(row.id);
    }
  }
  sameSet(new Set(discovered.keys()), new Set(catalog.keys()), 'Playwright cases');
  for (const [id, current] of discovered) {
    for (const [name, value] of Object.entries(current)) {
      check(
        catalog.get(id)[name] === value,
        'Changed ' + name + ' for ' + id + ' ' + current.source,
      );
    }
  }
}

export function checkSpecFiles(ownership) {
  const specs = files('tests/integration')
    .filter((name) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(name))
    .map((name) => name.slice(prefix.length))
    .filter((file) => !excluded(file));
  sameSet(new Set(specs), new Set(ownership.keys()), 'Integration files on disk');
}
