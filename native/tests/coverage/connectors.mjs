import { sameSet } from './source.mjs';
import { sources } from './registries.mjs';

const wizard = 'src/features/datasource-wizard/components/';
const remote = wizard + 'remote-database-config.tsx';
const ice = wizard + 'iceberg-catalog-config.tsx';
const plan = 'remote plans keep credentials out of SQL and JSON';
const icePlan = 'remote Iceberg modes and managed endpoints build supported DuckDB options';
const prompt = 'remote state validates before connecting and clears credentials on close';
const restored =
  'remote workspace reopen restores metadata without live handles credentials or credential SQL';
const publicCloud =
  'remote cloud ATTACH resolves public objects directly and preserves the original source';
const privateCloud =
  'remote cloud tokens are bound to direct HTTPS requests and cleared on account change';
const lake = wizard + 'ducklake-catalog-config.tsx';
const lakePlan = 'remote lake plans scope storage credentials to approved roots';

// The loopback data shapes below come from native/tests/remote.py. For services
// without a local server, load the same table into an authorized test catalog.
// Absence of service access is a blocker, never a successful connection test.
const connections = [
  [
    'http-local',
    remote,
    'explicit loopback HTTP development connection',
    'sales.duckdb, main.sales',
    5,
    plan,
  ],
  [
    'https',
    remote,
    'trusted HTTPS with direct reads and range requests',
    'sales.duckdb, main.sales',
    5,
    plan,
  ],
  [
    'https-private',
    remote,
    'trusted HTTPS with ephemeral bearer authorization',
    'private.duckdb, main.sales',
    5,
    plan,
  ],
  [
    's3',
    remote,
    'S3 public object with default region',
    'test-bucket/public.duckdb, main.sales',
    5,
    plan,
  ],
  [
    's3-signed',
    remote,
    'S3 private object with default endpoint, explicit region and a temporary signed session',
    'test-bucket/private.duckdb, main.sales',
    5,
    plan,
  ],
  [
    's3-custom',
    remote,
    'S3 with explicit compatible endpoint, region and session signing',
    'test-bucket/data.parquet',
    2,
    plan,
  ],
  [
    'gcs',
    sources.protocols,
    'Anonymous GCS object via a validated gcs:// bucket path',
    'test-bucket/reports/public.duckdb, main.sales',
    5,
    publicCloud,
  ],
  [
    'gcs-private',
    sources.protocols,
    'GCS gcs:// object with a session bearer token over direct HTTPS',
    'test-bucket/reports/private.duckdb, main.sales',
    5,
    privateCloud,
  ],
  [
    'azure',
    sources.protocols,
    'Anonymous Azure object via an azure:// container and explicit account',
    'my-container/reports/public.duckdb, main.sales',
    5,
    publicCloud,
  ],
  [
    'azure-private',
    sources.protocols,
    'Azure private object via a fully qualified account host with a session bearer token over direct HTTPS',
    'my-container/reports/private.duckdb, main.sales',
    5,
    privateCloud,
  ],
  ['iceberg-none', ice, 'Iceberg REST with anonymous access', 'sales.orders', 2, icePlan],
  [
    'iceberg-oauth2',
    ice,
    'Iceberg REST with OAuth2 client credentials and short-lived token',
    'sales.orders',
    2,
    icePlan,
  ],
  ['iceberg-bearer', ice, 'Iceberg REST with explicit session bearer', 'sales.orders', 2, icePlan],
  [
    'iceberg-sigv4',
    ice,
    'Iceberg REST with SigV4, execute-api service and explicit region',
    'sales.orders',
    2,
    icePlan,
  ],
  [
    'glue',
    ice,
    'AWS Glue with region, account warehouse and temporary SigV4 session',
    'sales.orders',
    2,
    icePlan,
  ],
  [
    's3-tables',
    ice,
    'AWS S3 Tables with bucket ARN, region and temporary SigV4 session',
    'sales.orders',
    2,
    icePlan,
  ],
  [
    'ducklake',
    lake,
    'DuckLake with public catalog and data path',
    'lake.ducklake, main.items',
    5,
    lakePlan,
  ],
  [
    'ducklake-bearer',
    lake,
    'DuckLake HTTPS catalog and approved same-origin data root using session bearer authorization',
    'lake.ducklake, main.items',
    5,
    lakePlan,
  ],
  [
    'ducklake-s3',
    lake,
    'DuckLake S3 catalog and approved data path using SigV4 and a compatible endpoint',
    'lake.ducklake, main.items',
    5,
    lakePlan,
  ],
  [
    'quack',
    wizard + 'quack-config.tsx',
    'Quack 2.0.1 with temporary authorization and explicit local TLS exception only on loopback',
    'main.items',
    5,
    prompt,
  ],
  [
    'quack-tls',
    wizard + 'quack-config.tsx',
    'Quack 2.0.1 with verified TLS and temporary server authorization',
    'main.items',
    5,
    prompt,
  ],
  [
    'motherduck',
    wizard + 'motherduck-config.tsx',
    'MotherDuck with explicit plugin opt-in, session token and two visible databases',
    'finance.main.sales plus a second catalog with a distinct marker',
    5,
    'remote MotherDuck asks before its download and keeps the session token outside persistence',
  ],
];

function extensions() {
  const probes = {
    json: ['numbers.json from native/tests/remote.py', 'two integers 7 and 8'],
    parquet: ['test-bucket/data.parquet from the loopback fixture', 'ten rows with revenue sum 90'],
    excel: [
      'a workbook with two sheets whose marker cells are 7 and 8',
      'two separate views returning the correct marker',
    ],
    readstat: [
      'all six tests/fixtures/readstat/sample files including compressed .zsav',
      'five records for DTA and SAS7BDAT, three each for SAV, ZSAV, XPT and POR',
    ],
    httpfs: [
      'loopback HTTP sales.duckdb and a signed compatible S3 data.parquet',
      'revenue totals of 225 and 90 respectively',
    ],
    avro: [
      'the real Avro manifest underlying native/tests/remote.py Iceberg snapshot',
      'one manifest entry pointing to the ten-row Parquet file',
    ],
    iceberg: [
      'the local REST catalog sales.orders',
      'schema i, revenue and sum 90 through the current snapshot',
    ],
    ducklake: [
      'the local lake.ducklake and its companion data path',
      'ten main.items rows and revenue sum 225',
    ],
    quack: [
      'a loopback DuckDB 2.0.1 Quack test server',
      'main.items returns 10 rows and revenue sum 225',
    ],
    motherduck: [
      'an authorized two-database test workspace with sales in finance',
      'both catalog names and revenue sum 225 from finance',
    ],
  };
  return Object.entries(probes).map(([library, [fixture, answer]]) => ({
    id: 'library-probe.' + library,
    task: '2',
    source: sources.remote,
    state: 'main',
    regression: 'manual',
    fixture: 'Installed target with ' + fixture,
    steps:
      'Identify and load the approved ' +
      library +
      ' implementation, query the fixture, test offline launch and repeat after a clean install',
    expected:
      'Actual read returns ' +
      answer +
      '. Record exact library version, ABI, license, signing, install method and offline availability.',
    effects:
      'Record binary and dependency digests, verify the source is untouched and a missing dependency gives a visible actionable failure',
  }));
}

export function connectors(web) {
  sameSet(
    new Set(web.auth),
    new Set(
      connections
        .filter(([id]) => id.startsWith('iceberg-'))
        .map(([id]) => id.slice('iceberg-'.length)),
    ),
    'Iceberg authorization modes',
  );
  sameSet(new Set(web.protocols), new Set(['https:', 's3:', 'gcs:', 'azure:']), 'Remote protocols');
  const rows = extensions();
  for (const format of ['csv', 'json']) {
    rows.push({
      id: 'remote.flat-' + format,
      task: '16',
      state: 'main',
      source: remote,
      fixture: 'Loopback native/tests/remote.py data/numbers.' + format + ' and a second tab',
      steps:
        'Register the file URL as probe, open main.data from the explorer, query SELECT sum(number) FROM probe.main.data in the other tab, then disconnect',
      expected:
        'The preview contains 7 and 8 once each, the query returns 15 and fresh reads fail after disconnect',
      effects:
        'The temporary view and access grant disappear together and neither source bytes nor unrelated tab settings change',
      regression: 'remote proxy accepts only configured public routes or loopback HTTP',
    });
  }
  for (const [id, source, mode, relation, factor, regression] of connections) {
    const sum = 45 * factor;
    const pairs = '10 rows with ids 0–9 and revenue sum ' + sum;
    const fixture =
      mode +
      ' on a real protocol server, ' +
      relation +
      ' containing i=0…9 and revenue=' +
      factor +
      '*i, local ids 0…9 and a second live tab';
    const probe = (action, state, steps, expected, effects, test = regression) =>
      rows.push({
        id: 'connector.' + id + '.' + action,
        task: '16',
        state,
        source,
        fixture,
        steps,
        expected,
        effects,
        regression: test,
        behavior: mode + ' / ' + action,
      });
    probe(
      'connect',
      'main',
      'Choose the wizard mode, enter alias finance_test, test the connection, go back, revisit, submit, search the explorer and refresh metadata',
      'A connected state appears once, lists ' +
        relation +
        ' and SELECT ordered by i returns ' +
        pairs,
      'The connection test creates no duplicate catalog, reopening the wizard exposes no earlier authorization',
    );
    probe(
      'join',
      'main',
      'Join remote i to the ten unique local ids, order by i, then export the joined result to CSV and reopen it with an independent reader',
      'The ordered result and the complete export both have ' +
        pairs +
        ', ending at revenue ' +
        9 * factor,
      'The export is finalized once and neither source is modified',
    );
    probe(
      'consumers',
      'main',
      'Open a schema diagram for the remote object, chart revenue by i and compare by i with an identical local query, then change the last local value',
      'Columns i and revenue are distinct, ten marks total ' +
        sum +
        ', comparison reports ten unchanged then nine unchanged and one modified',
      'Closing consumers releases temporary results without detaching the source or changing the selected grid page',
    );
    probe(
      'denied',
      'denied',
      'Withhold server permission for the test resource, attempt Test and Add, inspect the wizard, explorer, notifications and sanitized server trace',
      'The denial is visible and retryable, no success or connected badge appears, the existing tab still reads its own source',
      'No partial catalog, unexpected request to a proxy, retained authorization, SQL history or log disclosure',
      prompt,
    );
    probe(
      'timeout',
      'error',
      'Delay the server past the documented timeout, let Test expire, then restore the server, retry and allow the old response to arrive',
      'Timeout is actionable and the new successful attempt alone publishes metadata for ' +
        relation,
      'The abandoned request never registers a second alias, leaks handles or overwrites the current dialog',
      prompt,
    );
    probe(
      'cancel',
      'interrupted',
      'Delay discovery, cancel the active connection operation and immediately use the unrelated tab, then retry on a healthy server',
      'Cancellation is distinct from failure and retry reads ' + pairs,
      'No late completion changes the current tab or resurrects a cancelled source, handles are reclaimed',
      prompt,
    );
    probe(
      'reopen',
      'restored',
      'Quit after a successful read, reopen offline, inspect catalog and cached data, reconnect explicitly with fresh input if required, then disconnect',
      'The saved alias stays visibly disconnected or stale until approval, reconnect returns ' +
        pairs +
        ', disconnect releases all owned catalogs',
      'No automatic SQL, old authorization or duplicate catalog survives restart and other sessions remain intact',
      restored,
    );
    if (!['http-local', 'https', 's3', 'gcs', 'azure', 'iceberg-none', 'ducklake'].includes(id)) {
      probe(
        'expiry',
        'denied',
        'Expire the session during metadata refresh, inspect the recovery prompt or protocol renewal and repeat the read with valid authorization',
        'Renewal or explicit re-entry restores ' +
          pairs +
          ' without presenting old results as current',
        'Only the approved service receives the replacement authorization and closing the session removes it',
        prompt,
      );
    }
  }
  return rows;
}
