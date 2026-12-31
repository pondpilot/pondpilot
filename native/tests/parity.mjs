// Web discovery uses the installed, locked web dependencies and launches no browser.
// See coverage/README.md for the separate installed-product qualification protocol.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inventory } from './coverage/inventory.mjs';
import { installedSuites } from './coverage/procedures.mjs';
import { check } from './coverage/source.mjs';

const print = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const args = process.argv.slice(2);
const command = args[0] ?? 'check';
const installed = Object.keys(installedSuites).map((name) => '--' + name);
const arity = {
  check: 0,
  '--list': 1,
  '--propose': 1,
  '--candidate': 3,
  '--draft': 3,
  '--record': 3,
  ...Object.fromEntries(installed.map((name) => [name, 3])),
  '--gallery': 2,
  '--status': 2,
  '--release': 2,
};

try {
  const propose = command === '--propose';
  check(
    Object.hasOwn(arity, command) &&
      (args.length === arity[command] || (propose && args.length === 2)) &&
      args.every((arg) => arg.trim()),
    'Usage: node tests/parity.mjs [--list | --propose [WEB_COMMIT] | --gallery DIR | --candidate DIR WEB_COMMIT | --draft DIR PLATFORM | --record DIR PLATFORM | ' +
      installed.join(' DIR OPERATOR | ') +
      ' DIR OPERATOR | --status DIR | --release DIR]',
  );
  const reference = [
    '--candidate',
    '--draft',
    '--record',
    ...installed,
    '--status',
    '--release',
  ].includes(command);
  const { lock, ...manifest } = inventory({
    release: reference,
    propose,
    webCommit: propose ? args[1] : undefined,
  });
  const { pinned, counts, platforms, cases } = manifest;
  if (command === 'check') {
    console.log(
      'Inventory only. ' +
        counts.playwright +
        ' web cases from ' +
        counts.specs +
        ' files, ' +
        counts.contracts +
        ' contracts, ' +
        counts.controls +
        ' controls, ' +
        counts.duckdb +
        ' DuckDB 2.0 cases and ' +
        counts.registry +
        ' expanded probes.',
    );
    console.log(
      counts.cases +
        ' cases × ' +
        platforms.length +
        ' targets. ' +
        counts.cases * platforms.length +
        ' results require separate installed-product evidence.',
    );
    console.log(counts.gallery + ' gallery scenes supply web references only.');
    if (!pinned)
      console.log('DuckDB pin recorded offline. Qualification requires both Git references.');
  } else if (command === '--list') {
    print({
      ...manifest,
      cases: cases.map((row) => ({ ...row, status: 'untested', evidence: [] })),
    });
  } else if (command === '--propose') {
    print(lock);
  } else {
    const { candidate, draft, record, installedLinux, qualify, galleryEvidence } =
      await import('./coverage/evidence.mjs');
    const dir = resolve(args[1]);
    if (command === '--gallery') print(galleryEvidence(manifest, dir));
    else if (command === '--candidate') print(candidate(manifest, dir, args[2]));
    else if (command === '--draft') print(draft(manifest, dir, args[2]));
    else if (command.startsWith('--installed-')) {
      const results = installedLinux(manifest, dir, args[2], command.slice(2));
      print(results);
      if (Object.values(results.recorded).some((report) => report.failed.length))
        process.exitCode = 1;
    } else if (command === '--record')
      print(record(manifest, dir, args[2], JSON.parse(readFileSync(0, 'utf8'))));
    else print(qualify(manifest, dir, command === '--release'));
  }
} catch (error) {
  console.error('Parity check failed. ' + error.message);
  process.exitCode = 1;
}
