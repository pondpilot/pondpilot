import { execFileSync } from 'node:child_process';
import {
  base,
  check,
  checkGroups,
  checkReferences,
  coverage,
  digest,
  duckChanges,
  duckdb,
  files,
  nativeBuild,
  platforms,
  read,
  root,
  sameSet,
  snapshot,
  sourceGroups,
  tsv,
  unique,
  webPaths,
} from './source.mjs';
import { checkDiscovery, checkSpecFiles, discover, listTests, owners } from './discovery.mjs';
import { matrix } from './matrix.mjs';
import { galleryLinks, galleryScenes } from './gallery.mjs';
import { surfaceLinks } from './registries.mjs';
import { outOfScope } from './remote-installed.mjs';
import { installedSuites, sqlPlans } from './procedures.mjs';

const fields = 'state fixture steps expected effects regression';
const states = ['main', 'empty', 'error', 'denied', 'interrupted', 'restored'];
const tasks = [...Array.from({ length: 15 }, (_, n) => String(n + 2)), '18'];
const excludedSuite =
  /^tests\/unit\/(ai-assistant\/|utils\/ai-(config|service-sanitize)\.test\.ts$|services\/secret-store\.test\.ts$)/;
const nonVisual = new Set([
  'host.clean-build',
  'duck.prepared',
  'release.integrity',
  'release.rejected',
  'release.web-gates',
  'release.native-gates',
  'release.reconcile',
]);

function nativeTests() {
  const tests = [];
  for (const file of files('native/app').filter((file) => file.endsWith('.blood'))) {
    for (const [, name] of read(file).matchAll(/^test "([^"]+)" \{/gm)) tests.push({ name, file });
  }
  return unique(tests, 'name', 'Blood test');
}

export function nativeChecks(entries, indexed) {
  const links = new Map();
  const justfile = read('native/justfile');
  const levels = ['bridge', 'development', 'installed', 'wine', 'interchange'];
  function link(ids, detail) {
    check(
      ids.length && new Set(ids).size === ids.length,
      'Empty or duplicate native mapping ' + detail.source,
    );
    for (const id of ids) {
      check(indexed.has(id), 'Unknown native mapping ' + detail.source + ' → ' + id);
      if (!links.has(id)) links.set(id, []);
      links.get(id).push(detail);
    }
  }
  unique(entries, 'source', 'native check');
  for (const { recipe, source, level, targets, cases } of entries) {
    const scope = targets === 'all' ? platforms : targets.split(',');
    check(
      scope.every((target) => platforms.includes(target)) && levels.includes(level),
      'Unknown native test scope ' + source,
    );
    check(
      /^[a-z-]+$/.test(recipe) && new RegExp('^' + recipe + '(?: [^:\\n]+)?:', 'm').test(justfile),
      'Missing native recipe ' + recipe,
    );
    const match = source.match(
      /^(native\/tests\/(?:coverage\/)?[a-z_-]+\.(py|sh|mjs))(?:#([a-z_]+))?$/,
    );
    check(match, 'Invalid native runner ' + source);
    const [, file, extension, routine] = match;
    const code = read(file);
    check(code.length, 'Missing native runner ' + source);
    if (routine) {
      check(
        extension === 'py' &&
          new RegExp('^def ' + routine + '\\(', 'm').test(code) &&
          new RegExp('^ +' + routine + '\\(', 'm').test(code),
        'Missing native Python routine or invocation ' + source,
      );
    }
    link(cases.split(' '), { recipe, level, targets: scope, source });
  }
  for (const name of ['comparison', 'grid', 'spotlight']) {
    const source = 'native/tests/' + name + '.md';
    const matches = read(source).matchAll(/^\| ([a-f0-9]{16}) \|/gm);
    link(
      [...matches].map((match) => match[1]),
      { level: 'procedure', source },
    );
  }
  return links;
}

// These routines exercise native engine behavior below the UI. Require a
// named routine invoked by its executable, not just a matching string in C.
export function bridgeLinks(entries, indexed) {
  const links = new Map();
  const justfile = read('native/justfile');
  const registered = new Set();
  for (const [source, routines] of Map.groupBy(entries, (entry) => entry.source)) {
    check(/^native\/tests\/[a-z_]+\.c$/.test(source), 'Invalid bridge test path ' + source);
    const code = read(source).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    const main = code.match(/^int main\([^)]*\)\s*\{([\s\S]*?)^\}/m)?.[1];
    const definitions = new Set(
      [...code.matchAll(/^static void (\w+)\([^)]*\)\s*\{/gm)].map((m) => m[1]),
    );
    const calls = new Set([...(main?.matchAll(/^\s+(\w+)\(/gm) ?? [])].map((m) => m[1]));
    for (const { recipe, routine, cases } of routines) {
      check(
        /^test-[a-z]+$/.test(recipe) && justfile.includes('\n' + recipe + ':'),
        'Missing bridge recipe ' + recipe,
      );
      const key = source + '#' + routine;
      check(
        !registered.has(key) && definitions.has(routine) && calls.has(routine),
        'Duplicate or missing called bridge routine ' + key,
      );
      registered.add(key);
      const ids = cases.split(' ');
      check(new Set(ids).size === ids.length, 'Duplicate bridge case for ' + key);
      for (const id of ids) {
        check(indexed.has(id), 'Unknown bridge case ' + key + ' → ' + id);
        if (!links.has(id)) links.set(id, []);
        links.get(id).push({ source, recipe, routine });
      }
    }
  }
  return links;
}

function suites(tree, indexed) {
  const entries = tsv(coverage + 'suites.tsv', 'source cases');
  const actual = [...tree.keys()].filter(
    (path) =>
      /^tests\/(unit|component|compatibility)\/.*\.(test|spec)\.[cm]?[jt]sx?$/.test(path) &&
      !excludedSuite.test(path),
  );
  sameSet(
    new Set(actual),
    new Set(unique(entries, 'source', 'web suite').keys()),
    'Web test suites',
  );
  const links = new Map();
  for (const { source, cases } of entries) {
    for (const id of cases.split(' ')) {
      check(indexed.has(id), 'Unknown native case ' + id + ' from ' + source);
      if (!links.has(id)) links.set(id, []);
      links.get(id).push({ source, sha256: tree.get(source) });
    }
  }
  return links;
}

// Branch-only fixtures, release inputs and unit tests may never appear in a
// Playwright list from the base tree. Require a disposition for each one.
export function branchLinks(primary, supplemental, branch, indexed) {
  const linked = new Set(primary.map((item) => item.source));
  const others = Object.keys(branch).filter(
    (path) => !linked.has(path) && !path.startsWith('tests/integration/ai-assistant/'),
  );
  sameSet(
    new Set(unique(supplemental, 'source', 'DuckDB support file').keys()),
    new Set(others),
    'DuckDB branch coverage',
  );
  const links = new Map();
  for (const { source, cases } of supplemental) {
    for (const id of cases.split(' ')) {
      check(indexed.has(id), 'Unknown DuckDB case ' + id + ' from ' + source);
      if (!links.has(id)) links.set(id, []);
      links.get(id).push({ source, commit: duckdb, blob: branch[source] });
    }
  }
  return links;
}

export function validateRows(rows, tests, tree, branch) {
  const index = unique(rows, 'id', 'parity case');
  const coverageByTask = new Map(tasks.map((task) => [task, new Set()]));
  for (const row of rows) {
    const { id, origin, source, state, regression } = row;
    check(/^[a-z0-9][a-z0-9.-]*$/.test(id), 'Invalid case ID ' + id);
    check(states.includes(state), 'Unknown state for ' + id);
    const seen = new Set();
    for (const task of row.task.split(',')) {
      check(!seen.has(task) && coverageByTask.has(task), 'Invalid task assignment for ' + id);
      seen.add(task);
      coverageByTask.get(task).add(state);
    }
    const reference = origin === 'duckdb' ? branch[source] : tree.get(source);
    check(reference && reference !== 'deleted', 'Missing reference for ' + id + ' ' + source);
    check(
      regression === 'manual' || tests.has(regression),
      'Missing Blood regression for ' + id + ' ' + regression,
    );
    for (const key of ['fixture', 'steps', 'expected', 'effects']) {
      check(
        typeof row[key] === 'string' &&
          row[key].trim().length >= 8 &&
          !/^(?:todo|tbd|pending$|placeholder$|same as above|not yet implemented)\b/i.test(
            row[key],
          ),
        'Missing ' + key + ' for ' + id,
      );
    }
  }
  for (const [task, covered] of coverageByTask) {
    sameSet(covered, new Set(states), 'Task ' + task + ' state coverage');
  }
  return index;
}

export function inventory({ release = false, propose = false, webCommit } = {}) {
  if (release || propose) {
    for (const script of ['editor-fixtures', 'editor-commands']) {
      execFileSync(process.execPath, ['native/tests/' + script + '.mjs'], {
        cwd: root,
        stdio: 'pipe',
      });
    }
  }
  const tree = snapshot(webPaths);
  const ownership = owners();
  checkSpecFiles(ownership);
  const web = tsv('native/tests/web-cases.tsv', 'id task source digest behavior origin ' + fields);
  const discovered = discover(listTests(), ownership);
  checkDiscovery(discovered, web, tree);
  const controls = tsv(coverage + 'controls.tsv', 'id task source ' + fields);
  const changes = tsv(coverage + 'duckdb.tsv', 'id task source ' + fields);
  const branchSources = tsv(coverage + 'branch-links.tsv', 'source cases');
  const registries = matrix();
  const gallery = galleryScenes();
  const bridge = tsv(coverage + 'bridge.tsv', 'recipe source routine cases');
  const native = tsv(coverage + 'native.tsv', 'recipe level targets source cases');
  const sql = sqlPlans;
  const assigned = new Set();
  for (const { key, ids, source, recipe } of Object.values(installedSuites)) {
    const runner = native.find((item) => item.source === source);
    check(
      runner?.level === 'installed' &&
        runner.recipe === recipe &&
        runner.targets === 'linux-wayland,linux-x11',
      'Missing installed runner for ' + key,
    );
    const mapped = new Set(runner.cases.split(' '));
    // The end-to-end workflow also has manual observations outside its
    // independently replayable subset.
    if (key !== 'installed') sameSet(mapped, new Set(ids), 'Installed mappings for ' + key);
    for (const id of ids) {
      check(mapped.has(id) && !assigned.has(id), 'Missing or duplicate installed mapping ' + id);
      assigned.add(id);
    }
  }
  const surfaces = tsv(coverage + 'surfaces.tsv', 'source kind control cases');
  const groups = {
    web,
    controls,
    duckdb: changes,
    branchSources,
    registries,
    gallery,
    surfaces,
    bridge,
    native,
    sql,
    suites: tsv(coverage + 'suites.tsv', 'source cases'),
  };
  const reviewed = Object.fromEntries(
    Object.entries(groups).map(([group, entries]) => [group, digest(entries)]),
  );
  const saved = JSON.parse(read(coverage + 'references.json'));
  const lock = propose
    ? {
        schema: 1,
        base,
        duckdb,
        reviewedWeb: webCommit ?? saved.reviewedWeb,
        web: sourceGroups(tree),
        duckChanges: duckChanges(),
        inventory: reviewed,
      }
    : saved;
  const pinned = checkReferences(lock, tree, release || propose);
  checkGroups(reviewed, lock.inventory, 'Procedure inventory');
  const rows = [
    ...web,
    ...controls.map((r) => ({ ...r, origin: 'control' })),
    ...changes.map((r) => ({ ...r, origin: 'duckdb' })),
    ...registries.map((r) => ({ ...r, origin: 'registry' })),
  ];
  const tests = nativeTests();
  const byID = validateRows(rows, tests, tree, lock.duckChanges);
  const links = suites(tree, byID);
  const supplemental = branchLinks(changes, branchSources, lock.duckChanges, byID);
  const nativeBridge = bridgeLinks(bridge, byID);
  const checks = nativeChecks(native, byID);
  const supporting = galleryLinks(gallery, byID);
  const registered = surfaceLinks(surfaces, tree, byID);
  const cases = rows
    .filter((row) => !Object.hasOwn(outOfScope, row.id))
    .map((row) => {
      const { source, regression, origin, id } = row;
      const branch = origin === 'duckdb';
      const reference = branch
        ? { commit: duckdb, blob: lock.duckChanges[source] }
        : { commit: lock.reviewedWeb, sha256: tree.get(source) };
      const detail = {
        ...row,
        reference,
        relatedSuites: links.get(id) ?? [],
        gallery: supporting.get(id) ?? [],
        surfaces: registered.get(id) ?? [],
        nativeTest: tests.get(regression) ?? null,
        bridgeTests: nativeBridge.get(id) ?? [],
        nativeChecks: checks.get(id) ?? [],
        branchSources: supplemental.get(id) ?? [],
        required: nonVisual.has(id) ? ['log'] : ['input', 'frame'],
        physicalGpu: ['host.renderer', 'host.performance', 'release.performance'].includes(id),
      };
      return { ...detail, revision: digest(detail) };
    });
  const counts = {
    specs: ownership.size,
    playwright: discovered.size,
    contracts: web.length - discovered.size,
    controls: controls.length,
    duckdb: changes.length,
    registry: registries.length,
    gallery: gallery.length,
    surfaces: surfaces.length,
    bridge: bridge.length,
    native: native.length,
    cases: cases.length,
  };
  return {
    lock,
    pinned,
    counts,
    schema: lock.schema,
    platforms,
    base,
    duckdb,
    reviewedWeb: lock.reviewedWeb,
    build: nativeBuild(),
    oracle: digest([lock, platforms, cases]),
    cases,
    gallery,
  };
}
