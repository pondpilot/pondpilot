import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';
import { webDigest } from '../../gallery/web-digest.mjs';
import { linuxModes } from './installed.mjs';
import { installedSuites as suites } from './procedures.mjs';
import {
  check,
  checkShipping,
  coverage,
  nativeBuild,
  platforms,
  root,
  sameSet,
  sha256,
  unique,
} from './source.mjs';

const systems = {
  'linux-wayland': ['linux', 'x86_64', 'Wayland'],
  'linux-x11': ['linux', 'x86_64', 'X11'],
  'macos-arm64': ['macos', 'arm64', 'macOS'],
  'windows-x64': ['windows', 'x64', 'Windows'],
};
const states = ['untested', 'blocked', 'skipped', 'partial', 'failed', 'passed'];
const requiredFiles = { input: 'input.log', frame: 'frame.png', log: 'run.log' };

function regular(path, directory = false) {
  const info = lstatSync(path);
  check(
    directory ? info.isDirectory() : info.isFile() && info.size > 0,
    'Empty or unsafe evidence path ' + path,
  );
  return info;
}

function readJSON(path) {
  regular(path);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function packageIdentities(dir) {
  try {
    return JSON.parse(
      execFileSync(
        'uv',
        [
          'run',
          '--offline',
          '--no-project',
          '--python',
          'python3',
          'python',
          '-B',
          coverage + 'packages.py',
          join(dir, 'packages'),
        ],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    );
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  }
}

export function candidate(manifest, dir, web) {
  regular(dir, true);
  checkShipping(web);
  const { schema, build, oracle, base, duckdb, reviewedWeb } = manifest;
  return {
    schema,
    build,
    oracle,
    base,
    duckdb,
    reviewedWeb,
    web,
    packages: packageIdentities(dir),
  };
}

function reviewedCandidate(manifest, dir) {
  const file = join(dir, 'candidate.json');
  check(existsSync(file), 'Missing candidate manifest ' + file);
  const recorded = readJSON(file);
  const current = candidate(manifest, dir, recorded.web);
  check(isDeepStrictEqual(recorded, current), 'Stale candidate, package, build or oracle');
  return current;
}

function binding(current, platform) {
  check(platforms.includes(platform), 'Unknown platform ' + platform);
  const { packages, ...identity } = current;
  const [system] = systems[platform];
  check(packages[system], 'Missing verified package for ' + platform);
  return { ...identity, platform, package: packages[system] };
}

export function template(manifest, current, platform) {
  const expected = binding(current, platform);
  const [, arch, display] = systems[platform];
  return {
    ...expected,
    run: '',
    operator: '',
    completedAt: '',
    installedSha256: '',
    host: { os: '', arch, display, cpu: '', gpu: '', renderer: '' },
    cases: manifest.cases.map(({ id, revision }) => ({ id, revision, status: 'untested' })),
  };
}

export function draft(manifest, dir, platform) {
  return template(manifest, reviewedCandidate(manifest, dir), platform);
}

function substantive(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/^(?:pass(?:ed)?|true|false|ok|n\/a|none|tbd|todo|pending|unknown|placeholder|as expected|same|untested|skipped)[.! ]*$/i.test(
      value.trim(),
    )
  );
}

// Screenshots must be complete 8-bit RGB/RGBA PNGs. A filename, PNG signature
// or truncated header by itself is insufficient to establish a rendered frame.
export function checkFrame(buffer, path) {
  const invalid = 'Invalid capture ' + path;
  check(buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', invalid);
  let i = 8;
  let stride;
  let channels;
  let height;
  let ended = false;
  const parts = [];
  while (i + 12 <= buffer.length && !ended) {
    const size = buffer.readUInt32BE(i);
    const tag = buffer.toString('ascii', i + 4, i + 8);
    const end = i + 8 + size;
    check(
      end + 4 <= buffer.length && crc32(buffer.subarray(i + 4, end)) === buffer.readUInt32BE(end),
      invalid,
    );
    const data = buffer.subarray(i + 8, end);
    if (tag === 'IHDR') {
      check(
        i === 8 &&
          size === 13 &&
          data[8] === 8 &&
          [2, 6].includes(data[9]) &&
          data[10] === 0 &&
          data[11] === 0 &&
          data[12] === 0,
        invalid,
      );
      const width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      check(width >= 64 && height >= 64 && width * height <= 64_000_000, invalid);
      channels = data[9] === 2 ? 3 : 4;
      stride = 1 + width * channels;
    } else if (tag === 'IDAT') {
      check(stride, invalid);
      parts.push(data);
    } else if (tag === 'IEND') ended = size === 0;
    i = end + 4;
  }
  check(ended && i === buffer.length && parts.length && stride, invalid);
  const pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: height * stride });
  check(pixels.length === height * stride, invalid);
  // A solid fill is a common failed capture. Until the first different
  // sample, every available PNG filter neighbor equals the first pixel.
  let varied = false;
  for (let row = 0; row < height; row++) {
    const filter = pixels[row * stride];
    check(filter <= 4, invalid);
    for (let x = 0; !varied && x < stride - 1; x++) {
      const color = pixels[1 + (x % channels)];
      const left = x < channels ? 0 : color;
      const up = row ? color : 0;
      const predictor = [0, left, up, (left + up) >> 1, left || up][filter];
      varied = pixels[row * stride + x + 1] !== color - predictor;
    }
  }
  check(varied, 'Blank capture ' + path);
}

function hashFile(path, start = 0) {
  const hash = createHash('sha256');
  const block = Buffer.allocUnsafe(1 << 16);
  const fd = openSync(path, 'r');
  try {
    let size;
    while ((size = readSync(fd, block, 0, block.length, start)) > 0) {
      hash.update(block.subarray(0, size));
      start += size;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

// The runner emits this as the first line before capturing the actual events.
// Hash the body separately so rewriting only a header cannot recycle a trace.
export function traceHeader(report, item) {
  return {
    id: item.id,
    revision: item.revision,
    platform: report.platform,
    run: report.run,
    installedSha256: report.installedSha256,
    packageSha256: report.package.sha256,
  };
}

function traceBody(path, report, item) {
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(8192);
    const n = readSync(fd, bytes);
    const end = bytes.indexOf(10);
    check(end > 0 && end < 4096, 'Missing trace header ' + path);
    const header = JSON.parse(bytes.toString('utf8', 0, end));
    check(
      isDeepStrictEqual(header, traceHeader(report, item)),
      'Stale or mismatched trace ' + path,
    );
    const text = bytes.toString('utf8', end + 1, n);
    check(
      substantive(text) && text.trim().length >= 8 && !text.includes('\0'),
      'Missing trace ' + path,
    );
    return hashFile(path, end + 1);
  } finally {
    closeSync(fd);
  }
}

function artifacts(dir, report, item, used, webFrames) {
  const { platform } = report;
  let folder = dir;
  for (const part of ['artifacts', platform, item.id]) {
    folder = join(folder, part);
    regular(folder, true);
  }
  const proof = {};
  for (const file of readdirSync(folder).sort()) {
    check(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(file), 'Unsafe artifact name ' + file);
    const path = join(folder, file);
    const info = regular(path);
    if (file.endsWith('.png')) {
      check(info.size <= 256 << 20, 'Oversized capture ' + path);
      const bytes = readFileSync(path);
      checkFrame(bytes, path);
      proof[file] = sha256(bytes);
      check(!webFrames.has(proof[file]), 'Web gallery frame used as native evidence ' + path);
    } else {
      if (item.required.some((kind) => requiredFiles[kind] === file)) {
        const signature = traceBody(path, report, item);
        check(!used.has(signature), 'Reused evidence for ' + platform + '/' + item.id);
        used.add(signature);
      }
      proof[file] = hashFile(path);
    }
  }
  for (const kind of item.required) {
    check(
      proof[requiredFiles[kind]],
      'Missing ' + requiredFiles[kind] + ' for ' + platform + '/' + item.id,
    );
  }
  return proof;
}

function verifyRun(report, platform) {
  const [os, arch, display] = systems[platform];
  const date = Date.parse(report.completedAt);
  check(
    substantive(report.run) &&
      substantive(report.operator) &&
      typeof report.completedAt === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(report.completedAt) &&
      Number.isFinite(date) &&
      date <= Date.now() &&
      new Date(date).toISOString().slice(0, 19) === report.completedAt.slice(0, 19),
    'Missing run identity, operator or UTC completion time for ' + platform,
  );
  check(
    report.host?.arch === arch &&
      report.host.display === display &&
      ['os', 'cpu', 'gpu', 'renderer'].every((key) => substantive(report.host[key])) &&
      report.host.os.toLowerCase().startsWith(os + ' ') &&
      /\d/.test(report.host.os),
    'Incomplete or mismatched host for ' + platform,
  );
  check(
    report.installedSha256 === report.package.binary,
    'Installed binary mismatch on ' + platform,
  );
  check(
    platform !== 'windows-x64' || !/\b(?:wine(?:64)?|proton)\b/i.test(report.host.os),
    'Windows qualification requires a native host',
  );
}

// --record only binds files to explicitly supplied results. It cannot create a
// passing result from a draft, a native unit-test name or a browser success.
export function validateReport(
  manifest,
  current,
  dir,
  platform,
  report,
  { record = false, used = new Set(), webFrames = new Set(), automated = false } = {},
) {
  const allowed = new Set(Object.keys(template(manifest, current, platform)));
  sameSet(new Set(Object.keys(report)), allowed, 'Report fields for ' + platform);
  for (const [key, value] of Object.entries(binding(current, platform))) {
    check(isDeepStrictEqual(report[key], value), 'Stale or mismatched ' + key + ' on ' + platform);
  }
  check(Array.isArray(report.cases), 'Expected case list on ' + platform);
  const actual = unique(report.cases, 'id', 'report case on ' + platform);
  const known = unique(manifest.cases, 'id', 'oracle case');
  for (const id of actual.keys()) check(known.has(id), 'Unknown reported case ' + id);
  const totals = Object.fromEntries(states.map((status) => [status, 0]));
  const gaps = [];
  let verifiedRun = false;
  for (const item of manifest.cases) {
    const row = actual.get(item.id);
    const label = platform + '/' + item.id;
    if (row) {
      check(row.revision === item.revision, 'Stale case revision ' + label);
      check(states.includes(row.status), 'Invalid case status ' + label);
      const allowedFields =
        row.status === 'passed'
          ? ['id', 'revision', 'status', 'observed', 'effects', 'evidence']
          : automated && row.status === 'failed'
            ? ['id', 'revision', 'status', 'reason', 'evidence']
            : ['id', 'revision', 'status', 'reason', 'owner'];
      check(
        Object.keys(row).every((name) => allowedFields.includes(name)),
        'Unexpected case field ' + label,
      );
    }
    const status = row?.status ?? 'untested';
    totals[status]++;
    if (status !== 'passed') {
      if (status !== 'untested') {
        check(substantive(row.reason), 'Supply a reason for ' + label + ' ' + status);
        if (status === 'blocked')
          check(substantive(row.owner), 'Supply a blocker owner for ' + label);
      }
      gaps.push({ id: item.id, status, reason: row?.reason, owner: row?.owner });
      if (!automated || status !== 'failed') continue;
    }
    if (!verifiedRun) {
      verifyRun(report, platform);
      verifiedRun = true;
    }
    if (status === 'passed' && item.physicalGpu) {
      const renderer = report.host.gpu + ' ' + report.host.renderer;
      check(
        !/\b(?:llvmpipe|lavapipe|softpipe|swiftshader|warp|software|Microsoft Basic Render Driver)\b/i.test(
          renderer,
        ),
        'Physical GPU evidence required for ' + label,
      );
    }
    if (status === 'passed')
      for (const [field, reference] of [
        ['observed', item.expected],
        ['effects', item.effects],
      ]) {
        check(
          substantive(row[field]) &&
            row[field].trim().length >= 8 &&
            row[field].trim() !== reference,
          'Missing actual ' + field + ' for ' + label,
        );
      }
    const proof = artifacts(dir, report, item, used, webFrames);
    if (record) check(row.evidence === undefined, 'Already recorded evidence for ' + label);
    else check(isDeepStrictEqual(proof, row.evidence), 'Missing or changed evidence for ' + label);
    if (record) row.evidence = proof;
  }
  return { totals, gaps };
}

function suite(name) {
  const config = suites[name];
  check(config && config.ids && config.results, 'Missing installed procedure verifier for ' + name);
  return config;
}

function checkNoOverlap(report, ids) {
  for (const { id, status } of report.cases)
    check(!ids.includes(id) || status === 'untested', 'Duplicate installed Linux result ' + id);
}

export function record(manifest, dir, platform, report) {
  const current = reviewedCandidate(manifest, dir);
  if (platform.startsWith('linux-')) {
    for (const name of Object.keys(suites)) {
      if (existsSync(join(dir, name))) checkNoOverlap(report, suite(name).ids);
    }
  }
  const gallery = join(dir, 'gallery');
  const webFrames = existsSync(gallery)
    ? new Set(galleryEvidence(manifest, gallery).captures.map((item) => item.frame))
    : new Set();
  validateReport(manifest, current, dir, platform, report, { record: true, webFrames });
  return report;
}

function observed(config, dir, platform, binary) {
  const { host, cases } = config.results(dir, platform, binary);
  check(
    Array.isArray(cases) && cases.length === config.ids.length,
    'Incomplete installed Linux observations for ' + platform,
  );
  return {
    host,
    cases: cases.map((row, i) => {
      const status = row.status ?? 'passed';
      check(
        ['failed', 'passed'].includes(status) && (!row.id || row.id === config.ids[i]),
        'Invalid installed outcome for ' + config.ids[i],
      );
      return status === 'passed'
        ? { status, observed: row.observed, effects: row.effects }
        : { status, reason: row.reason };
    }),
  };
}

// Keep the actual operator, run and renderer of each automated workflow
// separate from later physical-machine reports. Recompute outcomes from
// the files even when the report and its stored hashes agree.
function installedReports(manifest, current, dir, used, webFrames, config) {
  const results = new Map();
  regular(dir, true);
  sameSet(
    new Set(readdirSync(dir)),
    new Set(['artifacts', 'linux-x11.json', 'linux-wayland.json']),
    'Installed Linux reports',
  );
  regular(join(dir, 'artifacts'), true);
  sameSet(
    new Set(readdirSync(join(dir, 'artifacts'))),
    new Set(linuxModes.map((mode) => 'linux-' + mode)),
    'Installed Linux displays',
  );
  for (const mode of linuxModes) {
    const platform = 'linux-' + mode;
    const report = readJSON(join(dir, platform + '.json'));
    check(
      isDeepStrictEqual(
        report.cases.map((row) => row.id),
        config.ids,
      ) && report.cases.every((row) => ['passed', 'failed'].includes(row.status)),
      'Incomplete installed Linux cases for ' + platform,
    );
    validateReport(manifest, current, dir, platform, report, { used, webFrames, automated: true });
    sameSet(
      new Set(readdirSync(join(dir, 'artifacts', platform))),
      new Set(config.ids),
      'Installed Linux artifacts for ' + platform,
    );
    const actual = observed(config, dir, platform, report.installedSha256);
    check(
      isDeepStrictEqual(actual.host, report.host) &&
        report.cases.every(({ id: _id, revision: _revision, evidence: _evidence, ...outcome }, i) =>
          isDeepStrictEqual(outcome, actual.cases[i]),
        ),
      'Wrong installed Linux observation or host for ' + platform,
    );
    results.set(platform, report);
  }
  return results;
}

export function validateReports(manifest, current, dir, reports, release, webGallery, stage) {
  const used = new Set();
  const webFrames = new Set(webGallery?.captures.map((item) => item.frame));
  const supplements = [];
  const targets = new Set(reports.keys());
  const reserved = new Set();
  for (const name of Object.keys(suites)) {
    const folder = stage?.name === name ? stage.path : join(dir, name);
    if (!existsSync(folder)) continue;
    const config = suite(name);
    for (const id of config.ids) {
      check(!reserved.has(id), 'Duplicate installed Linux result ' + id);
      reserved.add(id);
    }
    const results = installedReports(manifest, current, folder, used, webFrames, config);
    for (const platform of results.keys()) targets.add(platform);
    supplements.push({ config, results });
  }
  const output = {};
  let missing = 0;
  for (const platform of platforms) {
    if (!targets.has(platform)) {
      missing += manifest.cases.length;
      output[platform] = { missingReport: true, untested: manifest.cases.length };
      continue;
    }
    const report = reports.get(platform) ?? template(manifest, current, platform);
    const result = validateReport(manifest, current, dir, platform, report, { used, webFrames });
    for (const { config, results } of supplements) {
      const recorded = results.get(platform);
      if (!recorded) continue;
      checkNoOverlap(report, config.ids);
      result.gaps = result.gaps.filter((row) => !config.ids.includes(row.id));
      const summary = { run: recorded.run, ids: [], failed: [] };
      for (const { id, status, reason } of recorded.cases) {
        result.totals.untested--;
        result.totals[status]++;
        if (status === 'passed') summary.ids.push(id);
        else {
          result.gaps.push({ id, status, reason });
          summary.failed.push({ id, reason });
        }
      }
      result[config.key] = summary;
    }
    const { totals, gaps } = result;
    missing += gaps.length;
    output[platform] = release ? totals : result;
  }
  if (release) {
    sameSet(targets, new Set(platforms), 'Installed target reports');
    check(!missing, missing + ' cases lack passing evidence. Run --status for details');
  }
  return { mode: release ? 'release' : 'development', missing, targets: output, webGallery };
}

function manualReports(dir) {
  const reports = new Map();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file === 'candidate.json') continue;
    const platform = file.slice(0, -5);
    check(platforms.includes(platform), 'Unknown qualification report ' + file);
    reports.set(platform, readJSON(join(dir, file)));
  }
  return reports;
}

export function qualify(manifest, dir, release) {
  const current = reviewedCandidate(manifest, dir);
  const reports = manualReports(dir);
  const gallery = join(dir, 'gallery');
  const webGallery = existsSync(gallery) ? galleryEvidence(manifest, gallery) : undefined;
  return validateReports(manifest, current, dir, reports, release, webGallery);
}

function runInstalled(config, dir, stage, reports, ids) {
  const work = mkdtempSync(join(stage, '.run-'));
  const request = {};
  const keys = config.traceKeys ?? ids;
  check(
    keys.length === ids.length && new Set(keys).size === keys.length,
    'Incomplete installed trace mapping',
  );
  for (const [mode, report] of reports) {
    const rows = unique(report.cases, 'id', 'installed procedure');
    request[mode] = Object.fromEntries(
      ids.map((id, i) => [keys[i], traceHeader(report, rows.get(id))]),
    );
  }
  writeFileSync(join(work, 'request.json'), JSON.stringify(request));
  if (config.inputs)
    writeFileSync(join(work, config.key + '.json'), JSON.stringify(config.inputs(ids)));
  execFileSync(
    'just',
    ['--tempdir', process.env.TMPDIR, config.recipe, join(dir, 'packages', 'linux-x86_64.tar.gz')],
    {
      cwd: join(root, 'native'),
      stdio: ['ignore', 2, 2],
      env: {
        ...process.env,
        POND_INSTALLED_EVIDENCE: work,
        POND_INSTALLED_SCENARIO: config.key,
        POND_INSTALLED_MODES: linuxModes.join(' '),
      },
    },
  );
  for (const [mode, report] of reports) {
    const input = join(work, mode);
    regular(input, true);
    sameSet(new Set(readdirSync(input)), new Set(ids), 'Installed Linux outputs ' + mode);
    for (const id of ids)
      renameSync(join(input, id), join(stage, 'artifacts', report.platform, id));
    config.references?.(stage, report.platform, ids);
  }
  rmSync(work, { recursive: true });
}

export function installedLinux(manifest, dir, operator, name = 'installed-linux') {
  check(
    process.platform === 'linux' && process.arch === 'x64' && process.env.TMPDIR,
    'Installed Linux runs need a Linux x86_64 host and disk-backed TMPDIR',
  );
  check(substantive(operator), 'Specify an accountable operator');
  const current = reviewedCandidate(manifest, dir);
  const config = suite(name);
  const final = join(dir, name);
  check(!existsSync(final), 'Already recorded installed Linux runs in ' + final);
  for (const [platform, report] of manualReports(dir)) {
    if (platform.startsWith('linux-')) checkNoOverlap(report, config.ids);
  }
  const stage = mkdtempSync(join(dir, '.installed-'));
  try {
    const reports = new Map();
    for (const mode of linuxModes) {
      const platform = 'linux-' + mode;
      const report = template(manifest, current, platform);
      report.operator = operator;
      report.run = randomUUID();
      report.installedSha256 = report.package.binary;
      const cases = unique(report.cases, 'id', 'oracle case');
      report.cases = config.ids.map((id) => {
        check(cases.has(id), 'Unknown installed result ' + id);
        return cases.get(id);
      });
      reports.set(mode, report);
      mkdirSync(join(stage, 'artifacts', platform), { recursive: true });
    }
    // Bound the number of independent launches in a private display session.
    // Nothing is published until every batch and uninstall has succeeded.
    const batch = config.batch ?? config.ids.length;
    for (let from = 0; from < config.ids.length; from += batch)
      runInstalled(config, dir, stage, reports, config.ids.slice(from, from + batch));
    check(
      nativeBuild() === current.build &&
        isDeepStrictEqual(current, reviewedCandidate(manifest, dir)),
      'Candidate changed during installed run',
    );
    for (const report of reports.values()) {
      const { platform } = report;
      const actual = observed(config, stage, platform, report.installedSha256);
      report.host = actual.host;
      report.completedAt = new Date().toISOString();
      report.cases.forEach((row, i) => Object.assign(row, actual.cases[i]));
      validateReport(manifest, current, stage, platform, report, { record: true, automated: true });
      writeFileSync(join(stage, platform + '.json'), JSON.stringify(report, null, 2) + '\n');
    }
    const gallery = join(dir, 'gallery');
    const web = existsSync(gallery) ? galleryEvidence(manifest, gallery) : undefined;
    const status = validateReports(manifest, current, dir, manualReports(dir), false, web, {
      name,
      path: stage,
    });
    renameSync(stage, final);
    return {
      directory: final,
      missing: status.missing,
      recorded: Object.fromEntries(
        [...reports.values()].map(({ platform }) => [
          platform,
          status.targets[platform][config.key],
        ]),
      ),
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// Optional output of native/gallery/reference.mjs. The web capture runner is
// never launched here and its records cannot populate an installed-app result.
export function galleryEvidence(manifest, dir) {
  regular(dir, true);
  const scenes = unique(manifest.gallery, 'scene', 'gallery scene');
  const viewports = { 850: 550, 1180: 768, 1440: 900 };
  const themes = ['light', 'dark'];
  const missing = new Set(
    [...scenes.keys()].flatMap((scene) =>
      Object.keys(viewports).flatMap((width) =>
        themes.map((theme) => [scene, width, theme].join('-')),
      ),
    ),
  );
  const files = readdirSync(dir).sort();
  const names = files.filter((name) => name !== 'capture.json');
  const records = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const path = join(dir, name);
    const screen = readJSON(path);
    const { scene, width, height, theme } = screen;
    const expected = scenes.get(scene);
    const stem = [scene, width, theme].join('-');
    check(
      expected &&
        Number.isInteger(width) &&
        viewports[width] === height &&
        missing.delete(stem) &&
        name === stem + '.json',
      'Unknown gallery capture ' + name,
    );
    check(
      isDeepStrictEqual(expected.trace, screen.trace) &&
        isDeepStrictEqual(expected.expected, screen.evidence),
      'Stale gallery actions or values ' + name,
    );
    sameSet(
      new Set(Object.keys(screen.controls ?? {})),
      new Set(expected.controls),
      'Gallery controls ' + name,
    );
    for (const target of Object.values(screen.controls)) {
      check(
        ['width', 'height', 'x', 'y'].every((field) => Number.isFinite(target[field])) &&
          target.width > 0 &&
          target.height > 0 &&
          target.x >= 0 &&
          target.y >= 0 &&
          target.x + target.width <= width &&
          target.y + target.height <= height &&
          [target.label, target.role].every((value) => typeof value === 'string' && value.trim()),
        'Missing or clipped gallery control ' + name,
      );
    }
    const png = join(dir, stem + '.png');
    check(regular(png).size <= 256 << 20, 'Oversized gallery capture ' + png);
    const frame = readFileSync(png);
    checkFrame(frame, png);
    check(
      frame.readUInt32BE(16) === width && frame.readUInt32BE(20) === height,
      'Wrong gallery dimensions ' + name,
    );
    records.push({ stem, cases: expected.cases, metadata: hashFile(path), frame: sha256(frame) });
  }
  check(records.length, 'No gallery captures in ' + dir);
  sameSet(
    new Set(names),
    new Set(records.flatMap(({ stem }) => [stem + '.json', stem + '.png'])),
    'Gallery files',
  );
  let capture = null;
  if (files.includes('capture.json')) {
    const path = join(dir, 'capture.json');
    const recorded = readJSON(path);
    const expected = Object.fromEntries(
      records.flatMap(({ stem, metadata, frame }) => [
        [stem + '.json', metadata],
        [stem + '.png', frame],
      ]),
    );
    check(
      typeof recorded.sources === 'string' && /^[a-f0-9]{64}$/.test(recorded.sources),
      'Missing web gallery source digest',
    );
    check(
      isDeepStrictEqual(recorded, { sources: recorded.sources, files: expected }),
      'Missing, changed or unexpected web gallery file in capture.json',
    );
    check(recorded.sources === webDigest(), 'Stale web gallery sources in capture.json');
    capture = { sources: recorded.sources, sha256: hashFile(path) };
  }
  const sharedFrames = [...Map.groupBy(records, (record) => record.frame).values()]
    .filter((group) => group.length > 1)
    .map((group) => group.map((record) => record.stem));
  return {
    supportingOnly: true,
    capture,
    missingCaptures: [...missing],
    sharedFrames,
    captures: records,
  };
}
