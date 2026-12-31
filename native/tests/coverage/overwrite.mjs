import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { check, sha256 } from './source.mjs';

const previous = sha256('original contents\n');
const changed = sha256('modified contents\n');
const sequence = [
  'launch',
  'run',
  'query',
  'prompt',
  'decline',
  'retry',
  'changed',
  'confirm',
  'stopped',
  'exit',
  'launch',
  'recovered',
  'audit',
  'rerun',
  'confirm',
  'cancelled',
  'confirm',
  'complete',
  'exit',
  'reader',
  'launch',
  'reopened',
  'audit',
];

const expected = new Map();
function reference(count, factor) {
  const key = count + '-' + factor;
  if (!expected.has(key)) {
    // Bound the generator's memory even for a multi-million-record export.
    const hash = createHash('sha256').update('i,amount');
    for (let start = 0; start < count; start += 8192) {
      const lines = [];
      for (let i = start; i < Math.min(start + 8192, count); i++) lines.push(i + ',' + i * factor);
      hash.update('\n' + lines.join('\n'));
    }
    expected.set(key, hash.digest('hex'));
  }
  return expected.get(key);
}

export function overwriteResult(id, read, host, platform, binary) {
  const crash = id === 'release.crash';
  const [count, factor, first, second] = crash ? [1_700_019, 5, 13, 19] : [2_000_003, 3, 7, 11];
  const select = 'SELECT i, i * ' + factor + ' AS amount FROM range(' + count + ') t(i)';
  const script =
    'CREATE TABLE audit(n INTEGER); INSERT INTO audit VALUES (' + first + '); SELECT n FROM audit';
  const file = crash ? 'Crash.sql' : 'Export.sql';
  const labels = ['interrupt', 'recover-export', 'second-recovery'];
  if (crash) labels.push('third-recovery');
  const steps = crash
    ? [...sequence, 'saved', 'exit', 'launch', 'restored', 'audit', 'exit']
    : [...sequence, 'exit'];
  const [header, ...events] = read('input.log')
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const all = (name) => events.filter((e) => e.event === name);
  const get = (name) => all(name)[0];
  check(
    header.id === id &&
      header.installedSha256 === binary &&
      header.platform === platform &&
      equal(
        events.map((e) => e.event),
        steps,
      ) &&
      events.every((e, i) => Number.isSafeInteger(e.ns) && e.ns > (events[i - 1]?.ns ?? 0)),
    'Missing or unordered installed overwrite steps',
  );
  const launches = all('launch');
  const originals = launches[0].originals;
  check(
    equal(
      launches.map((e) => e.label),
      labels,
    ) &&
      new Set(launches.map((e) => e.pid)).size === labels.length &&
      new Set(launches.map((e) => e.owner)).size === labels.length &&
      originals[file] === sha256(script) &&
      ['workspace.json', 'pondpilot.db'].every((key) => /^[a-f0-9]{64}$/.test(originals[key])),
    'Expected distinct installed launches, workspace owners and source digests',
  );
  for (const [i, run] of launches.entries()) {
    const exit = all('exit')[i];
    check(
      run.pid > 0 &&
        run.pid === exit.pid &&
        run.binary === binary &&
        run.os === host.os &&
        run.arch === host.arch &&
        run.cpu === host.cpu &&
        'linux-' + run.display === platform &&
        'Vulkan ' + run.driver === host.renderer &&
        equal(run.files, i ? [] : [file]) &&
        run.lock &&
        /^[a-f0-9]{64}$/.test(run.owner) &&
        exit.marker === (i ? null : run.owner) &&
        exit.code === (i ? 0 : -9) &&
        !exit.lock &&
        equal(originals, run.originals) &&
        equal(originals, exit.originals),
      'Wrong interrupted process, status, host or preserved workspace',
    );
  }
  const query = get('query');
  check(
    get('run').sql === script &&
      equal(get('run').rows, [[String(first)]]) &&
      equal(get('run').keys, ['ctrl+Return']) &&
      equal(query.keys, ['ctrl+s', 'ctrl+Return']) &&
      query.sql === 'INSERT INTO audit VALUES (' + second + '); ' + select &&
      query.rows === count &&
      get('rerun').sql === select &&
      get('rerun').rows === count &&
      equal(get('rerun').keys, ['ctrl+Return']) &&
      all('audit').every(
        (e) =>
          e.sql === 'SELECT count(*) AS n, sum(n) AS total FROM audit' &&
          equal(e.rows, [['2', String(first + second)]]),
      ) &&
      /^[a-f0-9]{64}$/.test(query.history) &&
      get('recovered').history === query.history &&
      get('reopened').history === query.history,
    'Lost query history or replayed a mutating statement during export recovery',
  );
  if (crash) {
    const saved = get('saved');
    const restored = get('restored');
    check(
      saved.sql === 'INSERT INTO audit VALUES (999)' &&
        equal(saved.keys, ['ctrl+s']) &&
        saved.sql === restored.sql &&
        saved.history === restored.history &&
        saved.history !== query.history &&
        /^[a-f0-9]{64}$/.test(saved.history),
      'Missing or changed unexecuted script across the second reopen',
    );
  }
  for (const [event, name] of Object.entries({
    prompt: 'frame.png',
    changed: 'changed.png',
    recovered: 'recovery.png',
    cancelled: 'cancelled.png',
    reopened: 'reopened.png',
    ...(crash ? { restored: 'unexecuted.png' } : {}),
  })) {
    const { frame } = get(event);
    check(
      frame.name === name && frame.sha256 === sha256(read(name)),
      'Missing overwrite frame ' + name,
    );
  }
  check(
    get('prompt').click === 'Export' &&
      get('prompt').target === 'previous.csv' &&
      get('decline').click === 'Go back' &&
      get('retry').click === 'Export' &&
      get('changed').click === 'Replace file' &&
      get('changed').message === 'The destination changed. Confirm replacement of the new file.' &&
      all('confirm').every(
        (e, i) => e.click === 'Replace file' && (!i || e.target === 'previous.csv'),
      ) &&
      equal(get('cancelled').keys, ['Escape']) &&
      get('cancelled').message === 'Export cancelled' &&
      get('cancelled').partial >= 65536 &&
      get('cancelled').partial < count * 10 &&
      get('recovered').message.startsWith('An export was interrupted.'),
    'Missing overwrite action or recovery warning',
  );
  const stopped = get('stopped');
  check(
    stopped.signal === 'SIGSTOP' &&
      stopped.partial >= 65536 &&
      stopped.partial < count * 10 &&
      stopped.journal &&
      stopped.stages.length === 1 &&
      /^\.pondpilot-export-[A-Za-z0-9]+$/.test(stopped.stages[0]) &&
      stopped.owner === stopped.receipt &&
      /^[a-f0-9]{64}$/.test(stopped.receipt),
    'No in-flight partial file with matching owner receipt',
  );
  for (const name of [
    'query',
    'prompt',
    'decline',
    'changed',
    'stopped',
    'recovered',
    'cancelled',
    'complete',
    'reopened',
    ...(crash ? ['saved', 'restored'] : []),
  ]) {
    const e = get(name);
    const early = ['query', 'prompt', 'decline'].includes(name);
    const committed = ['complete', 'reopened', 'saved', 'restored'].includes(name);
    check(
      (e === stopped || (!e.journal && !e.stages.length)) &&
        e.sha256 === (committed ? reference(count, factor) : early ? previous : changed) &&
        e.bytes === (committed ? get('reader').bytes : 18),
      'Wrong output or stray staging file at ' + name,
    );
  }
  const reader = get('reader');
  const compressed = read('previous.csv.gz');
  const bytes = gunzipSync(compressed, { maxOutputLength: 32 << 20 });
  check(
    reader.reader === 'csv' &&
      reader.records === count &&
      reader.compressed === sha256(compressed) &&
      reader.bytes === bytes.length &&
      reader.sha256 === sha256(bytes) &&
      reader.sha256 === reference(count, factor),
    'Incomplete CSV after recovery',
  );
  if (crash)
    return {
      observed:
        'Recovered a stopped export after ' +
        stopped.partial +
        ' bytes with ' +
        launches.length +
        ' distinct owners. The second reopen restored the saved INSERT without executing it.',
      effects:
        'Audit count 2 and sum ' +
        (first + second) +
        ' on three checks. Preserved the other workspace SHA-256 ' +
        originals['workspace.json'] +
        ' and read ' +
        reader.records +
        ' replacement records.',
    };
  return {
    observed:
      'Declined replacement, detected changed bytes, stopped the writer after ' +
      stopped.partial +
      ' bytes, cancelled the first retry and read ' +
      reader.records +
      ' complete CSV records.',
    effects:
      'Two restarts kept audit count 2 and sum 18 with no staged file. Final SHA-256 ' +
      reader.sha256 +
      '.',
  };
}
