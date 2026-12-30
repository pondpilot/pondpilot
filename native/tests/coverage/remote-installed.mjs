// Only commands with public fixture inputs go into the private desktop.
// Expected query rows, authorization, routing and lifecycle checks live here.
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { runInNewContext } from 'node:vm';
import { PNG } from 'playwright-core/lib/utilsBundle';
import ts from 'typescript';
import { connectors } from './connectors.mjs';
import { file, installedHost } from './installed.mjs';
import { verifyProvenance } from './provenance.mjs';
import { check, duckdb, read as readSource, root, sameSet, sha256 } from './source.mjs';

const matrix = connectors({
  auth: ['none', 'oauth2', 'bearer', 'sigv4'],
  protocols: ['https:', 's3:', 'gcs:', 'azure:'],
}).filter((row) => row.task === '16');
const wizard = {
  navigation: '0a5928afbd4f4513',
  url: '4b1a3a00786a2baf',
  alias: '3b37473686a6dd93',
  pending: '027f976070c1039f',
  legacy: '8993a13fdb226bdb',
  quack: '278dd83a8b4eebd2',
  catalog: '523cc2fabd5a5af7',
};
const controls = [
  'remote.empty',
  'remote.alias',
  'remote.proxy-auto',
  'remote.proxy-manual',
  'remote.proxy-denied',
  'remote.sql',
  'remote.reconnect',
  'remote.actions',
  'remote.cancel',
  'remote.auth-expiry',
  'remote.sql-restore',
  'remote.url-policy',
  'remote.auth-scope',
  'remote.mask',
  'remote.azure-account',
  'duck.quack-core',
  'duck.quack-cli',
  'duck.quack-wizard',
  'duck.motherduck',
  'duck.motherduck-version',
  'duck.quack-retry',
];
const probeModes = {
  httpfs: 'httpfs',
  avro: 'iceberg-none',
  iceberg: 'iceberg-none',
  ducklake: 'ducklake',
  quack: 'quack',
};
const ids = [
  ...Object.values(wizard),
  ...controls,
  ...matrix.map((r) => r.id),
  'access.tls',
  'access.redaction',
  ...Object.keys(probeModes).map((library) => 'library-probe.' + library),
];
// These require either a live service account or a vetted optional artifact.
// Reserve them for separate evidence. An offline refusal cannot satisfy them.
export const remoteBlocked = Object.fromEntries(
  ids
    .filter((id) => id.includes('motherduck'))
    .map((id) => [
      id,
      id.endsWith('-version')
        ? 'Check the installed package manager against the pinned MotherDuck build and invalid version metadata offline.'
        : 'An authorized two-catalog MotherDuck workspace is unavailable in the loopback-only test desktop.',
    ]),
);
// Web behaviors the desktop client does not promise. They stay in the web list
// so drift is still detected, and leave the installed case list.
export const outOfScope = {
  [wizard.legacy]:
    'Quack protocol 1 servers (DuckDB 1.5.x) are unsupported by decision of 2026-12-28. The client names protocol 3 in its error.',
};
export const remoteIds = ids.filter(
  (id) => !Object.hasOwn(remoteBlocked, id) && !Object.hasOwn(outOfScope, id),
);

const host = 'https://files.test';
const local = 'http://127.0.0.1:18080';
const catalog = 'https://catalog.test';
const proxy = 'https://proxy.test';
const bucket = 's3://test-bucket/';
const shortAzure = 'azure://my-container/reports/';
const fqAzure = 'azure://sampleacct.blob.core.windows.net/my-container/reports/';
const gcs = 'gcs://test-bucket/reports/';
const alias = 'finance_test';
const test = 'Test connection';
const item = 'main.items';
const sales = 'main.sales';
const orders = 'sales.orders';
const step = (op, args = {}, expect = {}) => ({ input: { op, ...args }, expect });
const shot = (action, frame = 'frame.png') => ({ ...action, input: { ...action.input, frame } });
const field = (name, text, expect) => step('field', { name, text }, expect);
const select = (name, expect) => step('select', { name }, expect);
const secret = (name, part = 'secret') => step('secret', { name, part });
const submit = (button, outcome = 'connected') => step('submit', { button }, { outcome });
const policy = (mode) => step('policy', { mode });
const pick = (name = 'Files & URLs') => step('pick', { name });
const back = step('back'),
  close = step('close'),
  open = step('open');
const quit = step('quit'),
  disconnect = step('disconnect');
const launch = (mode) => step('launch', { mode });
const change = (name) => step('switch', { name });
const manage = (name = alias, online = true) => step('manage', { alias: name }, { online });
const connected = (table, name = alias) => step('connected', { table, alias: name });
const expand = (table, name = alias) => step('expand', { table, alias: name });
const query = (sql, headers, rows, options = {}) =>
  step('query', { ...options, sql }, { headers, rows });
const marker = (sql) => query(sql, ['marker'], [['731']]);
const localProbe = marker('SELECT marker FROM local_marker');
const twoTabs = [
  change('Local'),
  marker('CREATE TEMP TABLE local_marker AS SELECT 731 AS marker; SELECT marker FROM local_marker'),
  change('Remote'),
];
const keys = ['i', 'revenue'];
const values = (factor = 5) =>
  Array.from({ length: 10 }, (_, i) => [String(i), String(i * factor)]);
const count = (name, n) =>
  query(
    "SELECT count(*) AS n FROM duckdb_databases() WHERE database_name = '" + name + "'",
    ['n'],
    [[String(n)]],
  );
const testPass = submit(test, 'tested');
const refresh = step('refresh', { button: 'Refresh' }, { outcome: 'refreshed' });
const delayed = step('submit', { button: test, pending: true }, { outcome: 'pending' });
const cancel = step('cancel');
const retry = [policy('timeout'), submit(test, 'timeout'), policy('online'), testPass];
const sign = [
  secret('Access key ID', 'id'),
  secret('Secret access key'),
  secret('AWS session token (optional)', 'session'),
];
const bearer = [secret('Bearer token')];

function profile(mode) {
  const data = {
    kind: 'Files & URLs',
    auth: 'none',
    table: sales,
    factor: 5,
    fields: [],
    private: [],
  };
  const url = {
    'http-local': local + '/sales.duckdb',
    https: host + '/sales.duckdb',
    'https-private': host + '/private.duckdb',
    s3: bucket + 'public.duckdb',
    's3-signed': bucket + 'private.duckdb',
    's3-custom': bucket + 'data.parquet',
    gcs: gcs + 'public.duckdb',
    'gcs-private': gcs + 'private.duckdb',
    azure: shortAzure + 'public.duckdb',
    'azure-private': fqAzure + 'private.duckdb',
    ducklake: host + '/lake.ducklake',
    'ducklake-bearer': host + '/lake.ducklake',
    'ducklake-s3': bucket + 'lake.ducklake',
    quack: 'quack:127.0.0.1:18080',
    'quack-tls': 'quack:quack.test:443',
    'flat-csv': local + '/data/numbers.csv',
    'flat-json': local + '/data/numbers.json',
  }[mode];
  if (mode.startsWith('iceberg-') || ['glue', 's3-tables'].includes(mode)) {
    const auth = mode.startsWith('iceberg-') ? mode.slice(8) : 'sigv4';
    const fields =
      mode === 'glue'
        ? [select('AWS Glue'), field('glue', '123456789012')]
        : mode === 's3-tables'
          ? [
              select('S3 Tables'),
              field('arn', 'arn:aws:s3tables:us-east-1:123456789012:bucket/test-bucket'),
            ]
          : [field('rest', catalog), field('warehouse', 'warehouse')];
    fields.push(field('storage', 'https://data.test/data/'));
    if (auth !== 'none' && mode.startsWith('iceberg-'))
      fields.push(select({ sigv4: 'AWS SigV4', oauth2: 'OAuth2', bearer: 'Bearer' }[auth]));
    return {
      ...data,
      kind: 'Iceberg',
      auth,
      table: orders,
      factor: 2,
      fields,
      private:
        auth === 'sigv4'
          ? sign
          : auth === 'oauth2'
            ? [secret('Client ID', 'id'), secret('Client secret')]
            : auth === 'bearer'
              ? bearer
              : [],
    };
  }
  check(url, 'Unknown remote profile ' + mode);
  data.url = url;
  const lake = mode.startsWith('ducklake'),
    quack = mode.startsWith('quack');
  if (lake || quack) {
    data.table = item;
    data.kind = lake ? 'DuckLake' : 'Quack';
  }
  data.fields.push(field(lake ? 'lake' : quack ? 'quack' : 'url', url));
  if (mode === 'azure') data.fields.push(field('account', 'sampleacct'));
  if (lake) data.fields.push(field('directory', url + '.files/'));
  if (mode === 's3-custom' || mode === 'ducklake-s3')
    data.fields.push(field('endpoint', 's3.test'));
  if (mode === 's3-custom' || mode.startsWith('flat-')) {
    data.table = 'main.data';
    data.factor = 2;
  }
  if (['s3-signed', 's3-custom', 'ducklake-s3'].includes(mode)) {
    data.fields.push(select('AWS SigV4'));
    if (mode === 's3-signed') data.fields.push(field('region', 'us-west-2'));
    data.auth = 'sigv4';
    data.private = sign;
  } else if (quack) {
    if (mode === 'quack') data.fields.push(select('No TLS (local)'));
    data.auth = 'token';
    data.private = [secret('Quack token')];
  } else if (mode.endsWith('-private') || mode === 'ducklake-bearer') {
    data.fields.push(select('Bearer'));
    data.auth = 'bearer';
    data.private =
      mode === 'gcs-private'
        ? [secret('Google Cloud access token')]
        : mode === 'azure-private'
          ? [secret('Azure Storage access token')]
          : bearer;
  }
  return data;
}

const enter = (p, name = alias) => [pick(p.kind), ...p.fields, field('alias', name), ...p.private];
const attach = (p, name = alias) => [submit('Connect'), connected(p.table, name)];
const read = (p, name = alias) =>
  query('SELECT i, revenue FROM ' + name + '.' + p.table + ' ORDER BY i', keys, values(p.factor));
const inspect = (expect = {}) => step('inspect', {}, expect);
const live = (p, name = alias) => [...enter(p, name), ...attach(p, name)];
const end = (name = alias) => [open, manage(name), disconnect, close, count(name, 0)];
const resume = (p, name = alias) => [
  manage(name, false),
  ...p.private,
  submit('Reconnect'),
  connected(p.table, name),
];
const checkLocal = [change('Local'), localProbe, change('Remote')];

function connectorPlan(mode, action) {
  const p = profile(mode);
  const start = [launch(mode), ...twoTabs, open, ...enter(p)];
  const add = attach(p);
  let steps;
  switch (action) {
    case 'connect':
      steps = [
        testPass,
        back,
        inspect({ empty: true }),
        ...enter(p),
        ...add,
        field('search', p.table.split('.')[1]),
        shot(refresh, 'catalog.png'),
        connected(p.table),
        close,
        shot(read(p)),
        count(alias, 1),
        ...end(),
      ];
      break;
    case 'join':
      steps = [
        ...add,
        close,
        shot(
          query(
            'SELECT r.i, r.revenue FROM ' +
              alias +
              '.' +
              p.table +
              ' r JOIN pondpilot.main.ids l ON r.i = l.i ORDER BY r.i',
            keys,
            values(p.factor),
          ),
        ),
        step('export'),
        ...end(),
      ];
      break;
    case 'consumers':
      steps = [
        ...add,
        close,
        read(p),
        step('schema', { alias, table: p.table }),
        step('chart'),
        shot(step('compare', { table: p.table, factor: p.factor })),
        read(p),
        ...end(),
      ];
      break;
    case 'denied':
      steps = [
        policy('denied'),
        submit(test, 'denied'),
        ...p.private,
        shot(submit('Connect', 'denied')),
        back,
        inspect({ empty: true }),
        close,
        count(alias, 0),
        ...checkLocal,
      ];
      break;
    case 'timeout':
      steps = [...retry, ...add, close, shot(read(p)), count(alias, 1), ...end()];
      steps[1] = shot(steps[1], 'timeout.png');
      break;
    case 'cancel':
      steps = [
        policy('delay'),
        delayed,
        shot(cancel, 'cancel.png'),
        close,
        ...checkLocal,
        count(alias, 0),
        open,
        ...live(p),
        close,
        shot(read(p)),
        ...end(),
      ];
      break;
    case 'reopen':
      steps = [
        ...add,
        close,
        read(p),
        quit,
        policy('offline'),
        launch(mode),
        shot(inspect({ offline: true }), 'restored.png'),
        open,
        inspect({ offline: true }),
        policy('rotate'),
        ...resume(p),
        close,
        shot(read(p)),
        ...end(),
      ];
      break;
    case 'expiry':
      steps = [
        ...add,
        close,
        read(p),
        open,
        manage(),
        policy('expired'),
        shot(step('refresh', { button: 'Refresh' }, { outcome: 'denied' }), 'expired.png'),
        policy('rotate'),
        ...p.private,
        submit('Reconnect'),
        connected(p.table),
        close,
        shot(read(p)),
        ...end(),
      ];
      break;
    default:
      throw Error('No connector action ' + action);
  }
  return [...start, ...steps, quit];
}

function libraryPlan(library) {
  const mode = probeModes[library];
  const p = profile(mode === 'httpfs' ? 'http-local' : mode);
  const signed = profile('s3-custom');
  const sum = (source, name = alias) =>
    query(
      'SELECT count(*) AS n, sum(revenue) AS total FROM ' + name + '.' + source.table,
      ['n', 'total'],
      [['10', String(45 * source.factor)]],
    );
  const steps = [];
  // Each install starts with a clean state. The second launch must restore
  // only the saved identity with no service access. Remove the private copy
  // of the module on the last launch and check both installer and UI errors.
  for (const number of [1, 2]) {
    steps.push(
      step('install', { number }),
      launch(mode),
      policy('online'),
      open,
      ...live(p),
      close,
      read(p),
      shot(sum(p), number === 1 ? 'frame.png' : 'reinstalled.png'),
    );
    if (library === 'avro')
      steps.push(
        shot(
          query(
            "SELECT data_file.file_path AS target, data_file.record_count AS n FROM read_avro('https://data.test/data/manifest.avro')",
            ['target', 'n'],
            [['https://data.test/data/orders.parquet', '10']],
            { widen: 200 },
          ),
          'manifest-' + number + '.png',
        ),
      );
    steps.push(...end());
    if (library === 'httpfs') {
      const name = 'signed_sales';
      steps.push(
        open,
        ...live(signed, name),
        close,
        read(signed, name),
        shot(sum(signed, name), 'signed-' + number + '.png'),
        ...end(name),
      );
    }
    steps.push(
      quit,
      policy('offline'),
      launch(mode),
      shot(inspect({ offline: true }), 'offline-' + number + '.png'),
      open,
      inspect({ offline: true }),
      close,
      quit,
    );
    if (number === 2)
      steps.push(
        step('hide'),
        launch(mode),
        open,
        manage(alias, false),
        ...p.private,
        shot(submit(test, 'extension'), 'missing.png'),
        close,
        count(alias, 0),
        quit,
        step('restore'),
      );
    steps.push(step('uninstall'));
  }
  return steps;
}

function plan(id) {
  if (id.startsWith('connector.')) return connectorPlan(...id.split('.').slice(1));
  if (id.startsWith('library-probe.')) return libraryPlan(id.split('.')[1]);
  return controlPlan(id);
}

export function remoteInputs(ids) {
  check(
    ids.length > 0 &&
      new Set(ids).size === ids.length &&
      ids.every((id) => remoteIds.includes(id) || Object.hasOwn(outOfScope, id)),
    'Unknown or duplicate installed remote procedure',
  );
  return Object.fromEntries(ids.map((id) => [id, structuredClone(plan(id).map((s) => s.input))]));
}

const enabled = { enabled: true };
const disabled = { enabled: false };
const malformed = { enabled: false, visible: 'Use HTTPS, S3, GCS or Azure' };
const missingAlias = { enabled: false, visible: 'Enter a database alias.' };
const click = (name, wait) => step('click', { name, wait });
const review = (sql, name, route = 'direct') => step('review', { sql }, { name, route });
const localAttach = (name, url = local + '/sales.duckdb') =>
  "ATTACH '" + url + '\' AS "' + name + '" (READ_ONLY)';
const https = profile('https');
const http = profile('http-local');
const account = profile('https-private');
const preflight = [pick(), field('alias', 'test_db')];
const probeInactive = step('blocked');
const denied = submit(test, 'denied');
const manual = step('preferences', { mode: 'manual', url: proxy });
const quack = profile('quack');
const quackName = 'quack_remote';
const quackRead = query(
  'SELECT name FROM quack_remote.main.quack_items WHERE id = 2',
  ['name'],
  [['beta']],
);
const ice = profile('iceberg-bearer');

function controlPlan(id) {
  const run = (mode, ...body) => [launch(mode), ...body, quit];
  const file = (...body) => run('http-local', open, ...body);
  const quackProbe = [
    open,
    ...enter(quack, quackName),
    submit('Connect'),
    connected('main.quack_items', quackName),
    field('search', 'quack_items'),
    close,
    expand('main.quack_items', quackName),
    shot(quackRead),
    ...end(quackName),
  ];
  switch (id) {
    case 'access.tls':
      return run(
        'https-private',
        open,
        pick(),
        field('url', 'https://mismatch.test/private.duckdb'),
        field('alias', alias),
        select('Bearer'),
        ...bearer,
        shot(submit(test, 'certificate'), 'rejected.png'),
        step('trust', {}, { peer: 'mismatch.test', empty: true }),
        inspect({ empty: true }),
        field('url', account.url, { cleared: 'Bearer token', enabled: false }),
        ...bearer,
        testPass,
        step('trust', {}, { peer: 'files.test', empty: true }),
        ...attach(account),
        close,
        shot(read(account)),
        ...end(),
      );
    case 'access.redaction':
      return run(
        'redaction',
        open,
        ...live(account),
        disconnect,
        ...bearer,
        policy('reflect'),
        shot(denied, 'reflected.png'),
        step('reflection'),
        close,
        step('private-sql'),
        step('report'),
        quit,
        policy('offline'),
        launch('redaction'),
        shot(step('private-review')),
        open,
        shot(manage(alias, false), 'offline.png'),
        probeInactive,
        close,
      );
    case wizard.navigation:
      return run(
        'http-local',
        click('Add data source', 'Add files'),
        pick(),
        shot(back),
        step('escape'),
      );
    case wizard.url:
      return file(...preflight, field('url', 'invalid-url', malformed), shot(probeInactive), close);
    case wizard.alias:
      return file(
        ...preflight,
        field('url', host + '/sales.duckdb', enabled),
        field('alias', '', missingAlias),
        shot(probeInactive),
        close,
      );
    case wizard.pending:
      return file(
        ...enter(http, 'test_db'),
        policy('pending'),
        delayed,
        shot(step('pending')),
        policy('denied'),
        step('released'),
        close,
        count('test_db', 0),
      );
    case 'remote.empty':
      return file(
        ...['Files & URLs', 'Quack', 'MotherDuck', 'DuckLake', 'Iceberg'].flatMap((kind) => [
          pick(kind),
          probeInactive,
          back,
        ]),
        shot(inspect({ empty: true })),
        close,
      );
    case 'remote.alias':
      return file(
        pick(),
        field('url', http.url),
        field('alias', 'sales', { enabled: false, visible: 'This name is already in use' }),
        probeInactive,
        field('alias', alias),
        field('url', 'invalid-url', malformed),
        field('alias', '', missingAlias),
        field('url', http.url),
        field('alias', alias, enabled),
        ...attach(http),
        close,
        shot(query('SELECT i FROM pondpilot.main.sales', ['i'], [['17']])),
        count(alias, 1),
        ...end(),
      );
    case 'remote.url-policy':
      return file(
        ...preflight,
        ...[
          host + '/sales.duckdb',
          bucket + 'public.duckdb',
          gcs + 'public.duckdb',
          fqAzure + 'public.duckdb',
        ].map((url) => field('url', url, enabled)),
        ...[
          'http://files.test/sales.duckdb',
          'https://files.test/',
          's3://test-bucket',
          'gcs://test-bucket',
          'azure://sampleacct.blob.core.windows.net/my-container',
          'file:///dataset.duckdb',
          'dataset.duckdb',
        ].map((url) => field('url', url, disabled)),
        shot(field('url', http.url, enabled)),
        close,
      );
    case 'remote.mask':
      return run(
        'iceberg-oauth2',
        open,
        pick('Iceberg'),
        field('rest', catalog),
        field('warehouse', 'warehouse'),
        field('alias', alias),
        select('OAuth2', disabled),
        step('mask'),
        secret('Client ID', 'id'),
        secret('Client secret'),
        select('Bearer', disabled),
        shot(select('OAuth2', disabled)),
        close,
      );
    case 'remote.proxy-auto':
      return run(
        'https',
        open,
        ...preflight,
        field('url', https.url),
        select('Automatic'),
        field('proxy', proxy),
        testPass,
        field('url', host + '/fallback.duckdb'),
        shot(submit(test, 'proxied')),
        field('url', host + '/private.duckdb'),
        select('Bearer'),
        ...bearer,
        testPass,
        policy('denied'),
        denied,
        close,
      );
    case 'remote.proxy-manual':
      return run(
        'https',
        manual,
        review(localAttach('direct_db', https.url), 'direct_db'),
        ...attach(https, 'direct_db'),
        disconnect,
        close,
        review(localAttach('public_db', 'proxy:' + https.url), 'public_db', 'manual'),
        submit('Connect', 'proxy'),
        shot(connected(sales, 'public_db')),
        disconnect,
        close,
      );
    case 'remote.proxy-denied':
      return run(
        'https-private',
        open,
        ...preflight,
        field('url', account.url),
        select('Proxy'),
        field('proxy', proxy),
        select('Bearer'),
        ...bearer,
        policy('denied'),
        denied,
        select('Anonymous'),
        select('Automatic'),
        select('Bearer'),
        ...bearer,
        shot(denied),
        close,
      );
    case 'remote.sql':
      return run(
        'http-local',
        ...twoTabs,
        open,
        ...live(https, 'second'),
        close,
        review(localAttach('Sales ledger'), 'Sales ledger'),
        ...attach(http, 'Sales ledger'),
        close,
        count('Sales ledger', 1),
        query('SELECT sum(revenue) AS total FROM "Sales ledger".main.sales', ['total'], [['225']]),
        step('detach', { alias: 'Sales ledger' }),
        close,
        count('Sales ledger', 0),
        shot(read(https, 'second')),
        ...checkLocal,
        ...end('second'),
      );
    case 'remote.actions':
      return run(
        'http-local',
        ...twoTabs,
        open,
        ...live(http),
        close,
        expand(sales),
        step('tree', { alias }),
        field('search', 'sales'),
        step('clipboard', { name: 'Copy name' }),
        step('clipboard', { name: 'Copy endpoint' }),
        field('search', 'news', { visible: 'No matching tables.' }),
        policy('updated'),
        refresh,
        shot(connected('audit.news')),
        close,
        query('SELECT revision FROM finance_test.audit.news', ['revision'], [['23']]),
        step('tree', { alias }),
        disconnect,
        close,
        count(alias, 0),
        ...checkLocal,
      );
    case 'remote.cancel':
      return run(
        'http-local',
        ...twoTabs,
        open,
        ...enter(http),
        policy('delay'),
        delayed,
        cancel,
        close,
        ...checkLocal,
        open,
        ...enter(http),
        ...retry,
        ...attach(http),
        close,
        count(alias, 1),
        shot(read(http)),
        ...end(),
        ...checkLocal,
      );
    case 'remote.reconnect':
    case wizard.catalog: {
      const contract = id === wizard.catalog;
      const other = contract ? [open, ...live(http, 'second'), close] : [];
      const lookup = contract
        ? query(
            'SELECT r.i, r.revenue FROM finance_test.main.sales r JOIN pondpilot.main.ids l USING (i) JOIN second.main.sales b USING (i) ORDER BY r.i',
            keys,
            values(),
          )
        : query('SELECT revision FROM finance_test.audit.changes', ['revision'], [['17']]);
      return run(
        'https-private',
        ...twoTabs,
        ...other,
        open,
        ...live(account),
        inspect({ schemas: true }),
        close,
        expand(sales),
        lookup,
        ...end(),
        quit,
        policy('offline'),
        launch('https-private'),
        open,
        shot(inspect({ offline: true }), 'offline.png'),
        policy('rotate'),
        ...resume(account),
        shot(inspect({ schemas: true })),
        close,
        read(account),
        ...end(),
      );
    }
    case 'remote.flat-csv':
    case 'remote.flat-json': {
      const p = profile(id.slice('remote.'.length));
      const sql = 'SELECT sum(number) FROM probe.main.data';
      return run(
        id.slice('remote.'.length),
        ...twoTabs,
        open,
        ...live(p, 'probe'),
        close,
        shot(step('preview', { table: 'main.data', alias: 'probe' }), 'preview.png'),
        change('Remote'),
        shot(query(sql, ['sum(number)'], [['15']])),
        ...end('probe'),
        step('unavailable', { sql }),
        ...checkLocal,
      );
    }
    case 'remote.azure-account': {
      const base = profile('azure');
      return run(
        'azure',
        open,
        pick(),
        field('alias', 'east'),
        field('url', base.url, {
          enabled: false,
          visible: 'Enter the Azure storage account name.',
        }),
        field('account', 'sampleacct', enabled),
        ...attach(base, 'east'),
        close,
        open,
        pick(),
        field('alias', 'west'),
        field('url', fqAzure + 'public.duckdb', {
          enabled: false,
          visible: 'That source is connected already.',
        }),
        probeInactive,
        field('url', base.url),
        field('account', 'sampleacct'),
        select('Bearer'),
        secret('Azure Storage access token'),
        field('account', 'otheracct', { enabled: false, cleared: 'Azure Storage access token' }),
        select('Anonymous'),
        ...attach(base, 'west'),
        close,
        shot(read(base, 'west')),
        read(base, 'east'),
        quit,
        policy('offline'),
        launch('azure'),
        open,
        inspect({ offline: true }),
        close,
      );
    }
    case 'remote.auth-expiry': {
      const p = profile('iceberg-oauth2');
      return run(
        'iceberg-oauth2',
        open,
        ...live(p),
        close,
        read(p),
        open,
        manage(),
        step('expire'),
        refresh,
        close,
        read(p),
        open,
        manage(),
        step('expire'),
        policy('refuse-renewal'),
        shot(step('refresh', { button: 'Refresh' }, { outcome: 'denied' }), 'denial.png'),
        policy('rotate'),
        ...p.private,
        submit('Reconnect'),
        connected(p.table),
        close,
        shot(read(p)),
        ...end(),
      );
    }
    case 'remote.auth-scope':
      return run(
        'iceberg-bearer',
        open,
        ...live(ice, 'first'),
        close,
        read(ice, 'first'),
        open,
        pick('Iceberg'),
        field('rest', catalog),
        field('warehouse', 'warehouse'),
        field('alias', 'second', { enabled: false, visible: 'That source is connected already.' }),
        probeInactive,
        field('warehouse', 'different'),
        select('Bearer', disabled),
        probeInactive,
        ...bearer,
        field('rest', 'https://second.test', { enabled: false, cleared: 'Bearer token' }),
        probeInactive,
        secret('Bearer token', 'other'),
        field('storage', 'https://data.test/data/', { enabled: false, cleared: 'Bearer token' }),
        secret('Bearer token', 'other'),
        ...attach(ice, 'second'),
        close,
        read(ice, 'second'),
        read(ice, 'first'),
        open,
        pick('Iceberg'),
        field('warehouse', 'third'),
        field('alias', 'third'),
        field('rest', catalog),
        select('Bearer', disabled),
        probeInactive,
        field('rest', 'https://second.test', disabled),
        probeInactive,
        close,
        ...end('second'),
        read(ice, 'first'),
        ...end('first'),
        quit,
        policy('offline'),
        launch('iceberg-bearer'),
        open,
        shot(manage('first', false)),
        probeInactive,
        close,
      );
    case 'remote.sql-restore':
      return run(
        'https-private',
        step('private-sql'),
        quit,
        policy('offline'),
        launch('https-private'),
        shot(step('private-review')),
      );
    case wizard.legacy:
    case wizard.quack:
    case 'duck.quack-cli':
      return run('quack', ...quackProbe);
    case 'duck.quack-wizard':
      return run('quack', ...quackProbe, open, manage(quackName, false), probeInactive, close);
    case 'duck.quack-core':
    case 'duck.quack-retry': {
      const missing = id === 'duck.quack-core';
      const mismatch = missing ? 'absent' : 'mismatched';
      const reject = [
        step('extension', { variant: mismatch }),
        launch('quack'),
        open,
        ...enter(quack, 'check_server'),
        shot(
          submit(missing ? download : 'Connect', missing ? 'extension' : 'unloadable'),
          'rejected.png',
        ),
        close,
        count('check_server', 0),
        quit,
        step('extension', { variant: 'restore' }),
      ];
      const good = [
        launch('quack'),
        open,
        ...live(quack),
        close,
        shot(read(quack)),
        ...end(),
        quit,
      ];
      const initial = [step('extension', { variant: 'obsolete' })];
      return [
        ...initial,
        ...(missing ? [...good, ...reject] : [...reject, ...good]),
        step('extension', { variant: 'clean' }),
      ];
    }
    default:
      throw new Error('No installed remote plan ' + id);
  }
}

const download = 'Download and connect';
const fields = {
  url: 'https://files.example.com/orders.duckdb',
  alias: 'Name for SQL queries',
  account: 'Account name, 3–24 lowercase letters or digits',
  region: 'us-east-1',
  endpoint: 'minio.example.com:9000',
  lake: 's3://bucket/catalog.ducklake',
  directory: 'Defaults to the catalog URL plus .files/',
  warehouse: 'Warehouse name or location',
  rest: 'https://catalog.example.com',
  storage: 's3://bucket/warehouse/',
  glue: 'AWS account ID or catalog name',
  arn: 'arn:aws:s3tables:us-east-1:…',
  quack: 'quack:localhost:9494',
  proxy: 'https://proxy.example.com',
  search: 'Search databases, schemas and tables',
};
const types = {
  'Files & URLs': 'file',
  Iceberg: 'iceberg',
  DuckLake: 'ducklake',
  Quack: 'quack',
  MotherDuck: 'motherduck',
};
const privateNames = {
  'Client ID': 'id',
  'Client secret': 'secret',
  'Access key ID': 'id',
  'Secret access key': 'secret',
  'AWS session token (optional)': 'session',
  'Bearer token': 'secret',
  'Google Cloud access token': 'secret',
  'Azure Storage access token': 'secret',
  'Quack token': 'secret',
  'MotherDuck token': 'secret',
};
const checkDigest = (digest) => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest);
const position = (at) =>
  Array.isArray(at) && at.length === 2 && at.every((n) => Number.isInteger(n) && n > 0 && n < 1500);
const messages = {
  unloadable:
    'Quack support could not load. Remove it under Extensions in Settings, then connect again to download it.',
  tested: 'Connection test passed.',
  proxied: 'Connection test passed through the proxy.',
  connected: 'Connected. Tables are available in the explorer.',
  proxy: 'Connected. Tables are available in the explorer.',
  refreshed: 'Catalog refreshed.',
  denied: 'Access denied. Check your credentials and permissions.',
  certificate: 'TLS verification failed. Check the certificate and host name.',
  timeout: 'Connection timed out. Check the server and try again.',
  pending: 'Testing connection…',
};
function unavailable(library = 'quack') {
  const label = {
    httpfs: 'HTTPFS',
    avro: 'Avro',
    iceberg: 'Iceberg',
    ducklake: 'DuckLake',
    quack: 'Quack',
  }[library];
  return ['HTTPFS', 'Avro'].includes(label)
    ? 'A signed DuckDB extension for ' + label + ' is unavailable. Reinstall PondPilot.'
    : 'Could not download ' + label + ' support. Check your connection and try again.';
}

function draft(kind) {
  return {
    kind,
    alias: '',
    url: '',
    auth: ['quack', 'motherduck'].includes(kind) ? 'token' : 'none',
    proxy: 'direct',
    proxy_url: '',
    s3_endpoint: '',
    azure_account: '',
    warehouse: '',
    endpoint_type: 'rest',
    oauth_uri: '',
    aws_region: 'us-east-1',
    aws_service: 'execute-api',
    storage: '',
    disable_ssl: false,
    note: '',
  };
}
function updateField(d, name, value) {
  const key =
    {
      rest: 'url',
      lake: 'url',
      quack: 'url',
      glue: 'warehouse',
      arn: 'warehouse',
      directory: 'storage',
      account: 'azure_account',
      proxy: 'proxy_url',
      endpoint: 's3_endpoint',
      region: 'aws_region',
    }[name] ?? name;
  if (name !== 'search') d[key] = value;
}
function updateSelection(d, name) {
  const auth = { Anonymous: 'none', Bearer: 'bearer', OAuth2: 'oauth2', 'AWS SigV4': 'sigv4' }[
    name
  ];
  if (auth) {
    d.auth = auth;
    if (auth !== 'none') d.proxy = 'direct';
  } else if (name === 'AWS Glue' || name === 'S3 Tables') {
    d.endpoint_type = name === 'AWS Glue' ? 'GLUE' : 'S3_TABLES';
    d.auth = 'sigv4';
  } else if (name === 'No TLS (local)') d.disable_ssl = true;
  else d.proxy = { Direct: 'direct', Automatic: 'auto', Proxy: 'manual' }[name];
}
function persisted(d) {
  const source = { ...d };
  if (!/^azure:\/\/[^/]+\/(?!$)/.test(d.url) || d.url.includes('.blob.core.windows.net/'))
    source.azure_account = '';
  if (d.proxy === 'direct') source.proxy_url = '';
  return source;
}
function endpoint(d) {
  if (d.kind === 'quack')
    return d.disable_ssl ? 'http://127.0.0.1:18080/quack' : 'https://quack.test/quack';
  if (d.endpoint_type !== 'rest')
    return (
      'https://' +
      (d.endpoint_type === 'GLUE' ? 'glue' : 's3tables') +
      '.us-east-1.amazonaws.com/iceberg'
    );
  if (d.url.startsWith('s3://')) {
    const path = d.url.slice(bucket.length);
    if (d.s3_endpoint) return 'https://s3.test/test-bucket/' + path;
    return 'https://test-bucket.s3.' + d.aws_region + '.amazonaws.com/' + path;
  }
  if (d.url.startsWith('gcs://')) return 'https://storage.googleapis.com/' + d.url.slice(6);
  if (d.url.startsWith('azure://'))
    return (
      'https://' +
      (d.azure_account ? d.azure_account + '.blob.core.windows.net/' : '') +
      d.url.slice(8)
    );
  return d.url;
}
function credentials(d, url, path) {
  if (url === 'data.test' || url === 'proxy.test') return ['anonymous'];
  if (url === 'second.test')
    return d.alias === 'second' && d.auth === 'bearer' ? ['secondary'] : [];
  if (d.kind === 'quack') return ['anonymous']; // The Quack server checks its own handshake.
  if (d.auth === 'oauth2')
    return path === '/v1/oauth/tokens' ? ['oauth-client'] : ['issued', 'renewed'];
  if (d.auth === 'sigv4') {
    const service =
      d.kind !== 'iceberg'
        ? 's3'
        : d.endpoint_type === 'GLUE'
          ? 'glue'
          : d.endpoint_type === 'S3_TABLES'
            ? 's3tables'
            : 'execute-api';
    return ['signed-' + d.aws_region + '-' + service];
  }
  return d.auth === 'bearer' ? ['bearer'] : ['anonymous'];
}
function requestMatches(request, d) {
  if (!d || !endpoint(d)) return false;
  const [transport, hostname, method, path, identity, code] = request;
  const target = new URL(endpoint(d));
  if (!['GET', 'HEAD', 'POST'].includes(method) || !Number.isInteger(code)) return false;
  if (transport !== (hostname === '127.0.0.1' ? 'http' : 'https')) return false;
  const fromProxy = hostname === 'proxy.test';
  const storage = hostname === 'data.test';
  if (fromProxy) {
    if (d.auth !== 'none' || d.proxy === 'direct' || d.proxy_url !== proxy) return false;
  } else if (storage) {
    if (
      d.kind !== 'iceberg' ||
      d.storage !== 'https://data.test/data/' ||
      !['/data/manifest.avro', '/data/snapshot.avro', '/data/orders.parquet'].includes(path)
    )
      return false;
  } else if (hostname !== target.hostname || d.proxy === 'manual') return false;
  if (!credentials(d, hostname, path).includes(identity)) return false;
  if (path === 'unknown' || ![200, 206, 403, 404, 502].includes(code)) return false;
  if (code === 404 && !path.endsWith('.wal')) return false;
  if (
    code === 502 &&
    (hostname !== 'files.test' || path !== '/fallback.duckdb' || d.proxy !== 'auto')
  )
    return false;
  if (code === 206 && method !== 'GET') return false;
  if (storage) return method !== 'POST';
  if (d.kind === 'iceberg') {
    if (path === '/v1/oauth/tokens') return method === 'POST' && identity === 'oauth-client';
    return (
      method === 'GET' &&
      [
        '/v1/config',
        '/v1/namespaces',
        '/v1/namespaces/sales/tables',
        '/v1/namespaces/sales/tables/orders',
      ].includes(path)
    );
  }
  if (d.kind === 'quack') return method === 'POST' && path === '/quack';
  if (path === 'lake-data') return d.kind === 'ducklake' && d.storage.endsWith('.ducklake.files/');
  const object = d.s3_endpoint && d.kind === 'ducklake' ? '/lake.ducklake' : target.pathname;
  return method !== 'POST' && [object, object + '.wal'].includes(path);
}

function checkObserved(host, key, condition) {
  if (!condition && host.failures.length < 6 && !host.failures.includes(key))
    host.failures.push(key);
}

function checkInputs(run, event, id) {
  const expected = id === 'remote.alias' ? 'sales.csv' : 'ids.csv';
  const sources = [expected, 'Local.sql', 'Remote.sql'];
  const originals = {
    'Remote.sql': 'SELECT 0 AS waiting',
    'Local.sql': 'SELECT 1 AS waiting',
    [expected]: expected === 'sales.csv' ? 'i\n17\n' : 'i\n0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n',
    'numbers.csv': 'number\n7\n8\n',
    'numbers.json': '[{"number":7},{"number":8}]',
  };
  checkObserved(
    run,
    'Unexpected initial documents',
    equal(event.files, run.launches ? [] : sources),
  );
  checkObserved(
    run,
    'Missing or changed data fixture',
    Object.entries(originals).every(([name, body]) => event.inputs[name] === sha256(body)) &&
      [
        'sales.duckdb',
        'updated.duckdb',
        'orders.parquet',
        'lake.ducklake',
        'snapshot.avro',
        'manifest.avro',
        'catalog.json',
      ].every((name) => checkDigest(event.inputs[name])) &&
      event.inputs['sales.duckdb'] !== event.inputs['updated.duckdb'] &&
      Object.keys(event.inputs).length === Object.keys(originals).length + 8 &&
      Object.entries(event.inputs).some(
        ([name, digest]) => /^ducklake-[a-f0-9-]{36}\.parquet$/.test(name) && checkDigest(digest),
      ),
  );
  if (run.inputs)
    checkObserved(run, 'Original source changed on restart', equal(event.inputs, run.inputs));
  run.inputs = event.inputs;
}

function observeServer(run, event, id) {
  if (event.server) {
    const keys = (obj) => Object.keys(obj).sort();
    const stop = ['code', 'pid'],
      start = ['beta', 'cli', 'code', 'pid', 'readiness', 'version'];
    if (id === wizard.legacy) {
      stop.push('removed');
      start.push('httpfs', 'quack');
      start.sort();
    }
    check(
      equal(keys(event.server), event.event === 'quit' ? stop : start) &&
        (!event.stopped || equal(keys(event.stopped), stop)),
      'Unexpected Quack service evidence',
    );
    checkObserved(
      run,
      'Unaudited Quack fixture',
      run.mode.startsWith('quack') &&
        event.server.code === 0 &&
        event.server.pid > 0 &&
        (!event.pid || event.pid !== event.server.pid),
    );
    if (event.server.version) {
      if (id === wizard.legacy)
        checkObserved(
          run,
          'Unverified legacy Quack fixture dependencies',
          event.server.httpfs ===
            '5bbd48f552870be4353c5ffb5eea58c7e430a6f469e557c281708dbc6b33aef1' &&
            event.server.quack === obsoleteQuack,
        );
      checkObserved(
        run,
        'CLI did not return beta',
        event.server.readiness === 'ok' &&
          event.server.beta === true &&
          checkDigest(event.server.cli) &&
          (id === wizard.legacy
            ? event.server.version === 'v1.5.2' &&
              event.server.cli ===
                'e7d04a9ca6ef1b4cadb0fff5dad19b1995915e5881b91f861fc60b9d7564503b'
            : event.server.version === 'v2.0.1'),
      );
      if (event.stopped)
        checkObserved(
          run,
          'Old Quack session still active',
          event.stopped.pid === run.server &&
            event.stopped.code === 0 &&
            event.stopped.pid !== event.server.pid,
        );
      run.server = event.server.pid;
    } else {
      checkObserved(run, 'Wrong Quack process closed', event.server.pid === run.server);
      if (id === wizard.legacy)
        checkObserved(run, 'Legacy database still present', event.server.removed === true);
      run.server = null;
    }
  }
}

// A deliberate read after detach is a user run too, even though it has no result grid.
function verifyAttempt(run, e, command) {
  checkObserved(
    run,
    'Wrong query or tab',
    e.target === 'Run all' &&
      e.sql === command.sql &&
      e.name === run.active &&
      e.tab === run.tabs.get(run.active)?.id,
  );
  checkObserved(
    run,
    'Stale result',
    /^\d+$/.test(e.recent) && !run.attempts.some((q) => q.tab === e.tab && q.recent === e.recent),
  );
  run.attempts.push(e);
}

function verifyQuery(run, e, expected) {
  const { headers, rows } = expected;
  checkObserved(
    run,
    'Wrong rendered columns or cells',
    equal(e.columns, headers) &&
      e.rendered.length === Math.min(6, rows.length) &&
      e.rendered.every(
        ([index, cells], i) =>
          (i === 5 ? /^(?:[6-9]|10)$/.test(index) : index === String(i + 1)) &&
          equal(cells, rows[Number(index) - 1]),
      ),
  );
  checkObserved(
    run,
    'Wrong result or grid dimensions',
    equal(e.headers, headers) &&
      equal(e.rows, rows) &&
      e.grid.startsWith(
        'Result grid. ' +
          rows.length +
          ' row' +
          (rows.length === 1 ? '' : 's') +
          '. ' +
          headers.length +
          ' column' +
          (headers.length === 1 ? '' : 's') +
          '.',
      ),
  );
  run.queries.push(e);
}

function checkSaved(run, e, op) {
  const state = e.saved;
  if (!state) return;
  check(
    equal(Object.keys(state).sort(), ['active', 'previews', 'remotes', 'sources', 'tabs']),
    'Unrecognized workspace data',
  );
  checkObserved(
    run,
    'Unexpected open preview or consumer',
    equal(state.previews, run.preview ? [run.preview] : []),
  );
  const rows = Array.from(run.sources.values());
  checkObserved(run, 'Unexpected saved source or options at ' + op, equal(state.remotes, rows));
  checkObserved(
    run,
    'Unexpected local source',
    equal(state.sources, [run.id === 'remote.alias' ? 'sales' : 'ids']),
  );
  checkObserved(
    run,
    'Lost workspace script',
    state.tabs.length === 2 && new Set(state.tabs.map((t) => t.id)).size === 2,
  );
  for (const name of ['Local', 'Remote']) {
    const tab = state.tabs.find((t) => t.name === name);
    const prior = run.tabs.get(name);
    const last = run.queries.findLast((q) => q.name === name);
    const queried = !!last;
    const defaults = queried
      ? { catalog: 'pondpilot', schema: 'main', search_path: 'pondpilot.main,memory.main' }
      : { catalog: '', schema: '', search_path: '' };
    const executed = run.attempts.filter((q) => q.name === name).map((q) => sha256(q.sql));
    checkObserved(
      run,
      'Unexpected changes to ' + name,
      tab &&
        tab.id > 0 &&
        tab.page === 0 &&
        (!prior || prior.id === tab.id) &&
        equal(tab.defaults, defaults) &&
        Array.isArray(tab.runs),
    );
    if (tab && Array.isArray(tab.runs)) {
      // Adjacent versions may coalesce. Retained SQL must appear in input
      // order and each attempt can account for at most one saved run.
      let next = 0;
      checkObserved(
        run,
        'Unexpected SQL in ' + name + ' history',
        tab.runs.every((digest) => {
          const index = executed.indexOf(digest, next);
          if (index === -1) return false;
          next = index + 1;
          return true;
        }),
      );
    }
    if (op === 'launch' && run.launches > 1)
      checkObserved(
        run,
        'Unexpected replay after restart',
        tab &&
          prior &&
          equal(tab.runs, prior.runs) &&
          equal(tab.rows, prior.rows) &&
          equal(tab.headers, prior.headers),
      );
    if (name === 'Local' || run.id.startsWith('connector.') || run.library) {
      checkObserved(
        run,
        'Unrelated result or history changed in ' + name,
        tab && equal(tab.rows, last?.rows ?? []) && equal(tab.headers, last?.headers ?? []),
      );
    }
    if (tab) run.tabs.set(name, tab);
  }
  if (
    run.mode &&
    (op === 'schema' ||
      op === 'chart' ||
      op === 'compare' ||
      (op === 'launch' && run.action === 'reopen' && run.launches === 2))
  ) {
    const remote = run.tabs.get('Remote');
    checkObserved(
      run,
      'Remote preview or page changed',
      state.active === 'Remote' &&
        equal(remote?.headers, keys) &&
        equal(remote?.rows, values(profile(run.mode).factor)),
    );
  }
}

function verifyControls(run, e, command, expected) {
  const { op } = command;
  const buttons = e.buttons ?? {};
  const visible = e.visible ?? [];
  const present = (text) => visible.some((s) => s.startsWith(text));
  const enabled = (name) => buttons[name]?.[0] === true;
  const disabled = (name) => buttons[name]?.[0] === false;
  // A connector without its extension offers the download instead.
  const removed = run.install?.hidden && !['httpfs', 'avro'].includes(run.library);
  const reopen = removed ? download : 'Reconnect';
  const add = ['Reconnect', download].find((name) => Object.hasOwn(buttons, name)) ?? 'Connect';
  const require = (ok, reason) => checkObserved(run, op + ' ' + reason, ok);
  require(Object.entries(e.private ?? {}).every(
    ([name, value]) => Object.hasOwn(privateNames, name) && ['Empty', 'Hidden'].includes(value),
  ), 'exposed or unknown private field');
  if (expected.enabled !== undefined)
    require(buttons[test]?.[0] === expected.enabled &&
      buttons[add]?.[0] === expected.enabled, 'unexpected submission state');
  if (expected.visible) require(present(expected.visible), 'missing validation message');
  if (expected.cleared)
    require(e.private?.[expected.cleared] === 'Empty', 'destination retained prior authorization');
  if (expected.empty)
    require(!present('Saved connections') &&
      !visible.some((v) => v === 'Offline' || v === 'Connected') &&
      e.saved?.remotes.length === 0, 'unexpected saved connection');
  if (expected.schemas)
    require(visible.includes('main.sales') && visible.includes('audit.changes'), 'missing schema');
  if (expected.offline)
    require(!present('●   ' + alias) &&
      !visible.includes('Connected') &&
      (visible.includes('Offline') ||
        visible.includes('○   ' + alias) ||
        Object.hasOwn(buttons, 'Reconnect') ||
        visible.includes('Saved preview')), 'missing offline state');
  switch (op) {
    case 'open':
      require(equal(e.targets, ['Add data source']) &&
        position(e.at) &&
        visible.includes('Add files'), 'wizard missing');
      break;
    case 'back':
      require(e.target === '←  Back' && visible.includes('Add files'), 'navigation missing');
      break;
    case 'close':
      require(e.target === 'Close' &&
        !enabled(test) &&
        !enabled('Disconnect') &&
        (!run.sidebar ||
          visible.includes(run.sidebar)), 'wizard still active or wrong sidebar state');
      break;
    case 'pick':
      require(e.target === command.name &&
        position(e.at) &&
        visible.includes(command.name) &&
        disabled(test) &&
        disabled(add) &&
        Object.values(e.private).every(
          (value) => value === 'Empty',
        ), 'wrong mode, stale credentials or active empty submit');
      if (run.id === 'remote.empty') {
        const inputs = {
          'Files & URLs': ['url', 'alias'],
          Quack: ['quack', 'alias'],
          MotherDuck: ['alias'],
          DuckLake: ['lake', 'alias', 'directory'],
          Iceberg: ['rest', 'warehouse', 'alias', 'storage'],
        }[command.name];
        const auth =
          command.name === 'Quack' || command.name === 'MotherDuck'
            ? [command.name + ' token']
            : [];
        require(equal(
          visible.filter((v) => Object.values(fields).includes(v)),
          inputs.map((n) => fields[n]),
        ) && equal(Object.keys(e.private), auth), 'wrong mode-specific fields');
      }
      break;
    case 'field':
      require(e.field === fields[command.name] && e.value === command.text, 'input mismatch');
      if (run.id === 'remote.url-policy' && expected.enabled && command.name === 'url') {
        if (command.text.startsWith(gcs))
          require(present('Direct HTTPS to storage.googleapis.com'), 'missing GCS destination');
        if (command.text.startsWith(fqAzure))
          require(present(
            'Direct HTTPS to sampleacct.blob.core.windows.net',
          ), 'missing Azure destination');
      }
      if (command.name === 'search' && command.text !== 'news')
        require(visible.some((label) =>
          label.endsWith('.' + command.text),
        ), 'missing search result');
      break;
    case 'secret':
      require(e.field === command.name &&
        e.private?.[e.field] === 'Hidden', 'missing masked input');
      if (run.draft?.kind !== 'quack')
        require(!buttons.Proxy && !buttons.Automatic, 'private connection allows proxy routing');
      if (run.id === 'remote.proxy-denied')
        require(present('Authenticated requests go directly'), 'private routing warning missing');
      break;
    case 'select':
      require(e.target === command.name &&
        equal(buttons[command.name], [true, true]), 'wrong selected option');
      if (command.name === 'Bearer' || command.name === 'OAuth2')
        require(Object.values(e.private).every(
          (x) => x === 'Empty',
        ), 'credential survived mode change');
      break;
    case 'submit':
    case 'refresh': {
      const outcome = expected.outcome;
      const status = outcome === 'extension' ? unavailable(run.library) : messages[outcome];
      require(e.target === command.button && visible.includes(status), 'missing ' +
        outcome +
        ' status');
      if (outcome === 'pending')
        require(e.pending &&
          !e.completed &&
          !buttons.Connect &&
          !buttons[test] &&
          enabled('Cancel'), 'actions available in flight');
      else if (outcome === 'certificate') {
        require(!e.requests.length &&
          enabled(test) &&
          enabled(add) &&
          !enabled('Disconnect') &&
          !present('●  Connected') &&
          !visible.includes(
            '●   ' + run.draft.alias,
          ), 'unverified host accessed or retry unavailable');
      } else if (['denied', 'extension', 'unloadable'].includes(outcome)) {
        require(!enabled('Disconnect') &&
          !present('●  Connected') &&
          !visible.includes('●   ' + run.draft.alias) &&
          !visible.includes(messages.connected) &&
          (enabled(test) || Object.values(e.private).includes('Empty')), 'denial not retryable');
        if (outcome === 'denied') {
          require(e.requests.some((r) => r[5] === 403), 'no server denial');
          if (run.draft.auth !== 'none')
            require(disabled(test) &&
              disabled(add) &&
              Object.values(e.private).length > 0 &&
              Object.values(e.private).every(
                (value) => value === 'Empty',
              ), 'rejected credential retained');
        }
        if (outcome !== 'denied')
          require(e.requests.length === 0, 'attempted network despite missing extension');
      } else if (outcome === 'timeout') {
        require(e.ns - run.prior >= 10e9 &&
          e.completed &&
          !e.pending &&
          e.requests.length > 0 &&
          enabled(test) &&
          !enabled('Disconnect'), 'timeout not reached or unavailable retry');
      } else {
        require(e.requests.some(
          (r) => r[5] === 200 || r[5] === 206,
        ), 'no successful protocol response');
        if (outcome === 'tested' || outcome === 'proxied')
          require(enabled(test) && !enabled('Disconnect'), 'test left a live handle');
        if (outcome === 'proxy' || outcome === 'proxied')
          require(e.requests.some(
            (r) => r[1] === 'proxy.test' && r[5] === 206,
          ), 'no approved proxy');
        if (outcome === 'proxied')
          require(e.requests[0][1] === 'files.test' &&
            e.requests[0][5] === 502, 'no direct failure before fallback');
        if (outcome === 'tested')
          require(!e.requests.some((r) => r[1] === 'proxy.test'), 'direct test used proxy');
      }
      break;
    }
    case 'connected':
      require(visible.includes(command.table) &&
        enabled('Refresh') &&
        enabled('Disconnect') &&
        !visible.includes('●   ' + command.alias) &&
        visible.filter((s) => s.startsWith('●  Connected')).length ===
          1, 'missing table or non-unique live connection');
      // The dialog covers the sidebar. Closing it must reveal this state.
      run.sidebar = '●   ' + command.alias;
      break;
    case 'disconnect':
      require(equal(e.targets, ['Disconnect', 'Disconnect']) &&
        e.confirm.startsWith('Disconnect this source') &&
        present('Disconnected.') &&
        !enabled('Disconnect') &&
        !visible.includes('●   ' + run.draft.alias) &&
        Object.values(e.private).every((v) => v === 'Empty'), 'session or credentials retained');
      run.sidebar = '○   ' + run.draft.alias;
      break;
    case 'cancel':
      require(e.target === 'Cancel' &&
        visible.includes('Operation cancelled.') &&
        !buttons.Disconnect &&
        e.completed &&
        e.requests.some(
          (r) => r[5] === 200 || r[5] === 206,
        ), 'cancel or late response misreported');
      break;
    case 'manage':
      require(position(e.at) &&
        (expected.online ? enabled('Disconnect') : Object.hasOwn(buttons, reopen)) &&
        Object.values(e.private).every(
          (v) => v === 'Empty',
        ), 'wrong connection status or stale private fields');
      if (!expected.online && run.draft?.auth !== 'none')
        require(disabled(reopen) &&
          disabled(test) &&
          Object.values(e.private).includes('Empty'), 'silent reconnect available');
      break;
    case 'blocked':
      require(e.at?.length === 2 &&
        e.at.every(position) &&
        disabled(test) &&
        disabled(add) &&
        e.requests.length === 0, 'invalid submission allowed');
      break;
    case 'switch':
      require(e.target === command.name && e.saved?.active === command.name, 'wrong active script');
      break;
  }
}

const approvedQuack = '3b6d81cbde2e5296ad389fed6a880fad5e331a3f6c6237a7c4c9fe5c91d91a5d';
const obsoleteQuack = '1633c910a2d7d2779878e5c77e1ddd07091ea5c1dc6a38192e70e70395774f4a';

// Observe the pinned web loader independently from the installed run. The
// query double is entirely in-process and can only record SQL. No repository,
// network, application store or DuckDB extension is accessible in this scope.
export function quackReference() {
  // This procedure belongs to the DuckDB branch. The main web checkout
  // still pins the older nightly artifact and has a different fallback order.
  const source = execFileSync('git', ['--no-lazy-fetch', 'show', duckdb + ':src/utils/quack.ts'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  check(
    sha256(source) === '05fc0dbf0e1927fdcefbc98f872b31e237c245082950e6e7b897cd61a762b6c1',
    'Unreviewed DuckDB branch Quack loader',
  );
  const begin = source.indexOf('export function buildAttachQuackQuery(');
  const end = source.indexOf('export async function resolveQuackToken(');
  check(begin >= 0 && end > begin, 'Review web Quack loader boundaries');
  const { outputText } = ts.transpileModule(source.slice(begin, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const box = {};
  // The fake pool resolves or rejects immediately. Drain all its microtasks
  // before inspecting the trace. A retry loop is bounded by the VM timeout.
  runInNewContext(
    `
    const exports = {};
    const getViteEnv=()=>({});
    const escapeSqlStringValue=s=>s;
    const toDuckDBIdentifier=s=>'"'+s+'"';
    const setTimeout=()=>1,clearTimeout=()=>{};
    ${outputText}
    const calls=[];
    let pins=0, attaches=0;
    const pool={async query(sql) {
      calls.push(sql);
      if (sql.startsWith("LOAD '") && ++pins===1) throw new Error("Pin unavailable");
      if (sql.includes('INSTALL quack')&&!sql.startsWith("INSTALL quack FROM 'https://"))
        throw new Error("Repository unavailable");
      if (sql.startsWith("ATTACH ") && ++attaches===1) throw new Error('Unrecognized storage type "quack"');
    }};
    exports.attachQuackConnection({pool,uri:'quack:127.0.0.1:18080',dbName:'fixture',disableSsl:true})
      .then(()=>globalThis.trace=JSON.stringify(calls),()=>globalThis.trace=null);
  `,
    box,
    {
      microtaskMode: 'afterEvaluate',
      timeout: 1000,
      contextCodeGeneration: { strings: false, wasm: false },
    },
  );
  const pinned = "LOAD 'https://extensions.duckdb.org/v2.0.1/wasm_eh/quack.duckdb_extension.wasm'";
  const attach = 'ATTACH \'quack:127.0.0.1:18080\' AS "fixture" (DISABLE_SSL true)';
  const repositories = [
    'core',
    'core_nightly',
    'community',
    "'https://community-extensions.duckdb.org'",
  ];
  const expected = [
    pinned,
    ...repositories.flatMap((name) => [
      'FORCE INSTALL quack FROM ' + name,
      'INSTALL quack FROM ' + name,
    ]),
    'LOAD quack',
    attach,
    pinned,
    attach,
  ];
  check(
    box.trace && equal(JSON.parse(box.trace), expected),
    'Unexpected pinned Quack fallback or retry order',
  );
  return JSON.parse(box.trace);
}

// Read the exported bitmap independently of the desktop driver's pixel
// count. The default chart has one zero at i=0 and nine nonzero blue bars.
function barHeights(png) {
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20);
  check(
    width > 500 && height > 200 && width * height <= 16_000_000,
    'Unexpected remote chart dimensions',
  );
  const { data } = PNG.sync.read(png, { checkCRC: true });
  const bars = [];
  let current = 0;
  for (let x = 0; x < width; x += 4) {
    let count = 0;
    for (let i = 4 * x; i < data.length; i += width * 4)
      if (data[i] === 0x49 && data[i + 1] === 0x57 && data[i + 2] === 0xc1 && data[i + 3] === 255)
        count++;
    if (count) current = Math.max(current, count);
    else if (current) {
      bars.push(current);
      current = 0;
    }
  }
  if (current) bars.push(current);
  return bars;
}

function specific(run, e, cmd, expected, artifact) {
  const require = (ok, reason) => checkObserved(run, cmd.op + ' ' + reason, ok);
  const privateFields = e.private ?? {};
  switch (cmd.op) {
    case 'trust':
      require(e.handshakes.length > 0 &&
        e.handshakes.every((host) => host === expected.peer), 'missing or unexpected TLS peer');
      break;
    case 'reflection':
      require(e.count >= 1 &&
        e.count === run.requests.filter((r) => r[4] === 'bearer' && r[5] === 403).length &&
        e.clean, 'server did not reflect the private value or a copy survived on disk');
      break;
    case 'report': {
      const [width, height] = e.size;
      const fields = ['UI Bug', 'Reporter\nAnonymous', 'Connection test returned an error.'];
      const header =
        'Technical context\nPondPilot v' + readSource('native/VERSION').trim() + ' · Desktop · Linux\nWindow  ' +
        width +
        ' × ' +
        height +
        '\nTabs  2     Scripts  2     Tabs with errors  0\nData sources  2\n';
      const types = ['csv (connected)  1', 'remote · Files & URLs (disconnected)  1'];
      const possible = [header + types.join('\n'), header + types.reverse().join('\n')];
      require(Number.isInteger(width) &&
        Number.isInteger(height) &&
        width > 760 &&
        height > 500 &&
        equal(e.actions, [
          'Report a bug',
          'Review report',
          'Copy report',
          'Edit report',
          'Cancel   Esc',
        ]) &&
        equal(e.fields, fields) &&
        e.unavailable &&
        !e.sending &&
        e.clean &&
        possible.some(
          (value) =>
            sha256(value) === e.context && sha256([...fields, value].join('\n\n')) === e.copy,
        ), 'preview or clipboard contained unexpected technical context or delivery was enabled');
      artifact('report.png', e.report);
      break;
    }
    case 'click':
      require(e.target === cmd.name && e.ready === cmd.wait, 'navigation failed');
      break;
    case 'escape':
      require(e.key === 'Escape' &&
        e.saved?.active === 'Remote', 'cancel did not return to editor');
      break;
    case 'pending':
      require(e.at?.length === 2 &&
        e.at.every(position) &&
        e.waiting &&
        !e.buttons.Connect &&
        !e.buttons[test] &&
        e.buttons.Cancel?.[0], 'submission not disabled');
      break;
    case 'released':
      require(e.completed &&
        e.buttons.Connect?.[0] &&
        e.buttons[test]?.[0] &&
        e.visible.includes(messages.denied), 'form stayed unavailable or did not report denial');
      break;
    case 'tree':
      require(e.target === '●   ' + cmd.alias &&
        e.buttons.Disconnect?.[0], 'missing live tree entry');
      break;
    case 'expand': {
      const [schema, table] = cmd.table.split('.');
      require(equal(e.actions, [
        '›  ' + cmd.alias,
        'Schema actions for "' + cmd.alias + '"."' + schema + '"',
        'Toggle columns for ' + table,
        '⌄  ' + cmd.alias,
      ]), 'missing database, schema or table in the explorer');
      break;
    }
    case 'clipboard': {
      const value = cmd.name === 'Copy name' ? '"finance_test"."main"."sales"' : http.url;
      require(e.target === cmd.name &&
        e.size === Buffer.byteLength(value) &&
        e.clipboard === sha256(value), 'incorrect clipboard bytes');
      break;
    }
    case 'mask':
      require(e.field === 'Client secret' &&
        equal(e.states, ['Empty', 'Hidden', 'Hidden', 'Empty']) &&
        equal(privateFields, {
          'Client ID': 'Empty',
          'Client secret': 'Empty',
        }), 'private selection exposed through accessibility');
      break;
    case 'private-sql':
      require(e.prior &&
        e.clean &&
        e.withheld &&
        equal(e.headers, []) &&
        equal(e.notices, [
          'Session only',
          ...(run.id === 'access.redaction'
            ? ['This query contains connection details and stays in this session.']
            : []),
          'Remove credentials from SQL. Enter them here for this session.',
          'Remove connection secrets before sharing.',
          'Remove connection secrets from Remote before export.',
        ]), 'unsafe SQL was replayable, retained or shareable');
      break;
    case 'private-review':
      require(e.notice === 'Private edits omitted' &&
        e.clean &&
        e.manual &&
        e.withheld &&
        e.content === 'SELECT 42 AS previous' &&
        equal(e.headers, []) &&
        e.versions.some(([kind]) => kind === 'manual') &&
        e.versions.every(
          ([, sql]) => sql === e.content,
        ), 'unsafe history or missing private edit warning');
      break;
    case 'review':
      require(e.notice === 'Review the connection settings. No SQL has run.' &&
        e.alias === expected.name &&
        e.url === cmd.sql.split("'")[1].replace(/^proxy:/, '') &&
        e.buttons[expected.route === 'manual' ? 'Proxy' : 'Direct']?.[1] &&
        !e.requests.length, 'wrong alias, routing or early connection');
      break;
    case 'detach':
      require(e.target === 'Disconnect' &&
        e.confirm.startsWith('Disconnect this source') &&
        e.buttons.Reconnect?.[0] &&
        !e.buttons.Disconnect &&
        !e.visible.includes('●   ' + cmd.alias), 'statement did not release the reviewed source');
      run.sidebar = '○   ' + cmd.alias;
      break;
    case 'preferences':
      require(e.section === 'Remote Databases' &&
        e.save === 'Save proxy' &&
        e.mode === 'Manual mode' &&
        e.manual === true &&
        e.url === proxy, 'proxy preference not saved');
      break;
    case 'preview':
      require(e.database === '›  probe' &&
        e.parent === 'Schema actions for "probe"."main"' &&
        e.target === 'data' &&
        equal(e.headers, ['number']) &&
        equal(e.rows, [['7'], ['8']]) &&
        e.tab !== run.tabs.get('Remote')?.id &&
        e.grid.startsWith('Result grid. 2 rows. 1 column.'), 'file preview mismatch');
      break;
    case 'unavailable':
      require(e.catalog === true &&
        e.position === 'Line 1, statement 1', 'missing catalog error after detach');
      require(!e.requests.length, 'network request after detach');
      break;
    case 'expire':
      require(e.elapsed >= 1e9 &&
        e.ns - run.prior >= 1e9 &&
        e.issued > 0, 'short-lived grant has not expired');
      break;
    case 'policy':
      require(e.policy ===
        (['rotate', 'updated'].includes(cmd.mode) ? 'online' : cmd.mode), 'wrong service policy');
      break;
    case 'schema': {
      const [schema, table] = cmd.table.split('.');
      const qualified = '"' + alias + '"."' + schema + '"."' + table + '"';
      require(equal(e.actions, [
        'Database actions for ' + alias,
        'Show schema',
        'Tables',
        qualified,
        'Inspect selection',
        '←  Diagram',
      ]) &&
        e.cards.some((label) =>
          label.includes('"' + alias + '"."' + schema + '"."' + table + '", 2 columns'),
        ) &&
        e.columns.length === 2 &&
        e.columns[0].startsWith('i  ') &&
        e.columns[1].startsWith('revenue  ') &&
        e.selected.table === qualified, 'wrong remote schema or columns');
      artifact('schema.png', e.schema);
      break;
    }
    case 'chart': {
      require(equal(e.actions, ['Chart', 'Copy PNG', '‹ Table']) &&
        e.surface.startsWith('Bar chart, 10 points') &&
        e.bars.length === 9 &&
        e.bars.at(-1) > 40 &&
        e.bars.every((h, i) => Math.abs(h - (e.bars.at(-1) * (i + 1)) / 9) < 3) &&
        e.attributes.includes('X-axis  i') &&
        e.attributes.includes('Y-axis  revenue') &&
        e.attributes.includes(
          'Aggregation · Sum',
        ), 'wrong chart axes, aggregation or rendered heights');
      require(equal(
        e.bars,
        barHeights(artifact('chart.png', e.chart)),
      ), 'clipboard image differs from the measured series');
      break;
    }
    case 'compare': {
      const [first, last] = e.snapshots;
      require(e.snapshots.length === 2 &&
        first.tab === last.tab &&
        first.at !== last.at &&
        e.actions.filter((x) => x === 'Run comparison').length === 2 &&
        e.snapshots.every(
          (s, i) =>
            s.mode === 'join' &&
            !s.partial &&
            equal(s.keys, ['i']) &&
            s.source.replaceAll('"', '') === alias + '.' + cmd.table &&
            s.query ===
              'SELECT i, i * ' +
                cmd.factor +
                (i ? ' + (i = 9)::BIGINT' : '') +
                ' AS revenue FROM range(10) t(i)' &&
            equal(s.counts, [0, 0, i, 10 - i]) &&
            s.badges.some((name) => name.includes('Unchanged (' + (10 - i) + ')')) &&
            (!i || s.badges.some((name) => name.includes('Modified (1)'))),
        ), 'remote comparison results or key mismatch');
      artifact('modified.png', e.modified);
      break;
    }
    case 'export': {
      const csv = artifact('values.csv', e.export);
      const rows = [keys, ...values(profile(run.mode).factor)];
      require(e.button === 'Export…' &&
        e.format === 'CSV' &&
        e.destination === 'values.csv' &&
        e.action === 'Export' &&
        equal(e.independent, rows) &&
        csv.equals(Buffer.from(rows.map((row) => row.join(',')).join('\n'))) &&
        e.commits.length === 1 &&
        [128, 256].includes(e.commits[0]) &&
        e.stages === 0, 'joined file, publication count or independent CSV read mismatch');
      break;
    }
    case 'extension': {
      const expected =
        cmd.variant === 'absent'
          ? null
          : cmd.variant === 'mismatched'
            ? obsoleteQuack
            : approvedQuack;
      require(e.installed === expected &&
        e.vetted === approvedQuack &&
        e.obsolete ===
          (cmd.variant === 'clean'
            ? null
            : obsoleteQuack), 'unexpected replacement or fallback artifacts');
      run.extension = expected;
      break;
    }
  }
}

function verifyRoutes(run, e, cmd) {
  const reqs = e.requests;
  check(
    Array.isArray(reqs) &&
      reqs.every(
        (r) =>
          r.length === 6 &&
          r.slice(0, 5).every((x) => typeof x === 'string' && x.length < 120) &&
          Number.isInteger(r[5]),
      ),
    'Malformed remote server trace',
  );
  if (reqs.length) {
    if (
      run.id === wizard.legacy &&
      cmd.op === 'submit' &&
      run.server &&
      equal(reqs, [['http', '127.0.0.1', 'POST', '/quack', 'anonymous', 500]])
    ) {
      checkObserved(
        run,
        'Pinned Quack v1.5.2 returned HTTP 500 for the installed v2.0.1 client',
        false,
      );
      run.legacyFailure = true;
      run.requests.push(...reqs);
      return;
    }
    checkObserved(
      run,
      'Network access during ' + cmd.op,
      run.policy !== 'offline' &&
        [
          'submit',
          'refresh',
          'cancel',
          'released',
          'query',
          'preview',
          'connected',
          'disconnect',
          'detach',
          'quit',
          'close',
          'schema',
          'chart',
          'compare',
          'export',
          'inspect',
          'switch',
          'manage',
          'policy',
        ].includes(cmd.op),
    );
    const sources = run.live.size ? [...run.live].map((alias) => run.sources.get(alias)) : [];
    const submitting = ['submit', 'refresh'].includes(cmd.op);
    // After attaching the second catalog, the explorer enumerates schemas
    // and tables in the already-connected one too. Those metadata reads
    // must still authenticate with the original catalog's own bearer.
    const activeRequest = (r) =>
      sources.some((d) => requestMatches(r, d)) &&
      (!submitting ||
        (run.id === 'remote.auth-scope' &&
          run.draft?.alias === 'second' &&
          r[1] === 'catalog.test' &&
          ['/v1/namespaces', '/v1/namespaces/sales/tables'].includes(r[3])));
    checkObserved(
      run,
      'Unexpected method, destination, path, status or authorization',
      reqs.every((r) => requestMatches(r, run.draft) || activeRequest(r)),
    );
    if (submitting)
      checkObserved(
        run,
        'No request sent to the selected connection',
        reqs.some((r) => requestMatches(r, run.draft)),
      );
    if (['denied', 'expired', 'reflect'].includes(run.policy))
      checkObserved(
        run,
        'Read succeeded after denial',
        reqs.every((r) => r[5] === 403),
      );
    else if (run.policy === 'refuse-renewal')
      checkObserved(
        run,
        'Unexpected request after renewal denial',
        reqs.every((r) => r[3] === '/v1/oauth/tokens' && r[5] === 403),
      );
    else if (run.policy !== 'pending')
      checkObserved(
        run,
        'Unexpected denial outside denial fixture',
        reqs.every((r) => r[5] !== 403),
      );
  }
  run.requests.push(...reqs);
}

function apply(run, cmd, expect, event) {
  switch (cmd.op) {
    case 'pick':
      run.draft = draft(types[cmd.name]);
      break;
    case 'review':
      run.draft = {
        ...draft('file'),
        alias: expect.name,
        url: cmd.sql.split("'")[1].replace(/^proxy:/, ''),
        proxy: expect.route,
        proxy_url: expect.route === 'manual' ? proxy : '',
      };
      break;
    case 'tree':
    case 'manage':
      run.draft = { ...run.sources.get(cmd.alias) };
      break;
    case 'field':
      updateField(run.draft, cmd.name, cmd.text);
      break;
    case 'select':
      updateSelection(run.draft, cmd.name);
      break;
    case 'policy':
      run.policy = event.policy;
      break;
    case 'cancel':
      run.policy = 'online';
      break;
    case 'connected':
      checkObserved(
        run,
        'Submitted alias differs from observed catalog',
        run.draft?.alias === cmd.alias,
      );
      run.sources.set(cmd.alias, persisted(run.draft));
      run.live.add(cmd.alias);
      break;
    case 'switch':
      run.active = cmd.name;
      break;
    case 'preview':
      run.preview = event.tab;
      break;
    case 'launch':
      run.active = 'Remote';
      break;
    case 'quit':
      run.sidebar = '';
      run.live.clear();
      run.draft = null;
      break;
    case 'detach':
      run.draft = { ...run.sources.get(cmd.alias) };
      run.live.delete(cmd.alias);
      break;
    case 'disconnect':
      run.live.delete(run.draft.alias);
      break;
    case 'refresh':
      if (expect.outcome === 'denied') run.live.delete(run.draft.alias);
      break;
    case 'close':
    case 'back':
      run.draft = null;
      break;
  }
}

function checkInstall(run, cmd, e) {
  const require = (ok, msg) => checkObserved(run, msg, ok);
  if (cmd.op === 'install') {
    check(
      !run.install &&
        !run.server &&
        !run.live.size &&
        e.empty &&
        e.policy === 'offline' &&
        checkDigest(e.instance),
      'Expected an empty, offline private installation',
    );
    run.sources.clear();
    run.tabs.clear();
    run.queries = [];
    run.attempts = [];
    run.launches = 0;
    run.policy = e.policy;
    run.install = {
      instance: e.instance,
      number: cmd.number,
      launches: [],
      start: run.requests.length,
      hidden: false,
    };
    return;
  }
  const entry = run.install;
  check(entry && !run.live.size, 'Missing private installation or live attachment');
  if (cmd.op === 'hide') {
    check(
      !entry.hidden &&
        e.diagnostic ===
          (['httpfs', 'avro'].includes(run.library)
            ? 'Package contents changed. Extract a fresh copy.'
            : 'Extension not installed.'),
      'Missing installer diagnostic',
    );
    entry.hidden = true;
    return;
  }
  if (cmd.op === 'restore') {
    check(entry.hidden && e.verified === true, 'Missing successful installer recheck');
    entry.hidden = false;
    return;
  }
  check(
    !entry.hidden &&
      e.record.instance === entry.instance &&
      e.record.number === entry.number &&
      equal(
        e.record.launches.map(({ pid, missing }) => ({ pid, missing })),
        entry.launches,
      ) &&
      !!e.record.missing === (entry.number === 2),
    'Different installation, dependency or observed process',
  );
  const requests = run.requests.slice(entry.start);
  const hit = (path, status = 200) => requests.some((r) => r[3] === path && r[5] === status);
  if (run.library === 'httpfs') {
    require(requests.some((r) =>
      equal(r, ['http', '127.0.0.1', 'GET', '/sales.duckdb', 'anonymous', 206]),
    ) &&
      requests.some((r) =>
        equal(r, [
          'https',
          's3.test',
          'GET',
          '/test-bucket/data.parquet',
          'signed-us-east-1-s3',
          206,
        ]),
      ), 'Missing loopback HTTP or signed S3 read');
  } else if (run.library === 'quack') {
    require(hit('/quack') && run.server === null, 'Missing Quack read or server cleanup');
  } else if (run.library === 'ducklake') {
    require(hit('/lake.ducklake', 206) &&
      hit('lake-data', 206), 'Missing DuckLake metadata or Parquet read');
  } else {
    require(icebergRead(hit), 'Missing REST, Avro or Parquet access');
  }
  run.records.push(e.record);
  run.install = null;
}

function icebergRead(hit) {
  return (
    [
      '/v1/config',
      '/v1/namespaces',
      '/v1/namespaces/sales/tables',
      '/v1/namespaces/sales/tables/orders',
      '/data/snapshot.avro',
      '/data/manifest.avro',
    ].every((path) => hit(path)) && hit('/data/orders.parquet', 206)
  );
}

function checkProtocol(run) {
  const { id, requests, action, mode } = run;
  const require = (ok, msg) => checkObserved(run, msg, ok);
  const hit = (path, status = 200) => requests.some((r) => r[3] === path && r[5] === status);
  if (id.startsWith('connector.') && action !== 'denied') {
    const p = profile(mode);
    if (p.kind === 'Iceberg') {
      require(icebergRead(hit), 'Incomplete REST, manifest or data reads');
    } else if (p.kind === 'Quack')
      require(hit('/quack') && run.server === null, 'Missing Quack execution or cleanup');
    else {
      require(requests.some((r) => r[2] === 'GET' && r[5] === 206), 'Missing real range read');
      if (p.kind === 'DuckLake')
        require(hit('lake-data', 206), 'DuckLake did not read a data file');
    }
    if (action === 'reopen')
      require(run.launches === 2 && !run.live.size, 'Restart or explicit disconnect missing');
    if (action === 'expiry')
      require(requests.some((r) => r[5] === 403), 'Rejected session not observed');
  }
  if (id === wizard.pending)
    require(equal(requests, [
      ['http', '127.0.0.1', 'HEAD', '/sales.duckdb', 'anonymous', 200],
      ['http', '127.0.0.1', 'GET', '/sales.duckdb', 'anonymous', 403],
    ]), 'Expected one metadata probe and one delayed data read');
  if (id === 'duck.quack-retry') {
    run.reference = quackReference();
    require(run.queries.filter((e) => e.sql.includes('main.items')).length ===
      1, 'Duplicated restored Quack query');
  }
  if (id === 'remote.auth-expiry')
    require(requests.filter((r) => r[3] === '/v1/oauth/tokens' && r[5] === 200).length >= 3 &&
      requests.some((r) => r[4] === 'renewed') &&
      requests.filter((r) => r[3] === '/v1/oauth/tokens' && r[5] === 403).length ===
        1, 'OAuth renewal, rejection or reauthorization missing');
  if (id === 'remote.proxy-denied')
    require(requests.length >= 2 &&
      requests.every(
        (r) => r[1] === 'files.test' && r[4] === 'bearer' && r[5] === 403,
      ), 'Authenticated proxy attempt did not remain direct');
  if (id === 'access.tls' || id === 'access.redaction') {
    require(requests.length > 0 &&
      requests.every((r) => r[0] === 'https' && r[1] === 'files.test' && r[4] === 'bearer') &&
      hit('/private.duckdb', 206), 'Unexpected private route or missing authenticated read');
    if (id === 'access.redaction')
      require(run.launches === 2 &&
        run.sources.size === 1 &&
        !run.queries.length &&
        hit('/private.duckdb', 403), 'Unexpected private statement execution or missing denial');
  }
  if (id === 'remote.azure-account')
    require(run.sources.size === 2 &&
      new Set(requests.map((r) => r[1])).size === 2, 'Azure identities were merged');
  if (id === 'remote.auth-scope')
    require(requests.some((r) => r[1] === 'second.test' && r[4] === 'secondary') &&
      requests.some((r) => r[1] === 'catalog.test' && r[4] === 'bearer') &&
      run.launches === 2 &&
      run.queries.filter((q) => q.sql.includes('first.sales.orders')).length ===
        3, 'Independent authorized scopes missing');
  if (
    [
      wizard.navigation,
      wizard.url,
      wizard.alias,
      'remote.empty',
      'remote.mask',
      'remote.url-policy',
      'remote.sql-restore',
    ].includes(id)
  )
    require(!requests.length && !run.sources.size, 'Validation or private review sent a request');
}

// Do not accept unreviewed extra output (for example raw HTTP headers) in
// diagnostics. Every advertised observation is required for its action.
const fieldsFor = {
  install: 'instance policy empty',
  uninstall: 'record',
  hide: 'diagnostic',
  restore: 'verified',
  trust: 'handshakes saved',
  reflection: 'count clean saved',
  report: 'actions fields size report copy context unavailable sending clean',
  launch: 'pid binary files os arch cpu display server driver saved inputs',
  quit: 'driver exit lock saved server inputs clean issues workspace database',
  extension: 'installed vetted obsolete',
  policy: 'policy',
  switch: 'target saved',
  query: 'target sql tab name recent headers rows grid columns rendered',
  open: 'targets at',
  close: 'target',
  back: 'target',
  pick: 'target at',
  select: 'target',
  field: 'field value',
  secret: 'field',
  submit: 'target pending completed',
  refresh: 'target pending completed',
  cancel: 'target completed',
  connected: 'saved',
  disconnect: 'targets confirm',
  manage: 'at',
  inspect: 'saved',
  click: 'target ready',
  escape: 'key saved',
  blocked: 'at saved',
  pending: 'at waiting',
  released: 'completed',
  tree: 'target',
  expand: 'actions saved',
  clipboard: 'target clipboard size',
  mask: 'field states',
  'private-sql': 'notices withheld headers prior clean',
  'private-review': 'notice manual withheld content headers versions clean',
  review: 'notice alias url',
  detach: 'confirm target',
  preferences: 'section save mode manual url',
  preview: 'database parent target tab headers rows grid',
  unavailable: 'target catalog position sql tab name recent',
  expire: 'elapsed issued',
  schema: 'actions cards columns selected schema saved',
  chart: 'actions surface attributes bars chart saved',
  compare: 'actions snapshots modified saved',
  export: 'button format destination action export independent commits stages',
};
const capturesControls = new Set(
  (
    'open close back pick select field secret submit refresh cancel connected disconnect ' +
    'manage inspect click blocked pending released tree mask review detach'
  ).split(' '),
);

function checkShape(run, e, cmd) {
  const { op } = cmd;
  check(Object.hasOwn(fieldsFor, op), 'Unknown remote observation');
  const fields = ['ns', 'event', 'command', 'requests', ...fieldsFor[op].split(' ')];
  if (capturesControls.has(op)) fields.push('buttons', 'private', 'visible');
  if (cmd.frame) fields.push('frame');
  if (op === 'launch' && run.id === 'access.tls') fields.push('certificate');
  if (op === 'policy' && cmd.mode === 'rotate' && run.mode.startsWith('quack'))
    fields.push('stopped', 'server');
  if ((op === 'launch' || op === 'quit') && run.extension !== undefined) fields.push('extension');
  check(
    equal(fields.sort(), Object.keys(e).sort()),
    'Missing or unexpected ' + op + ' observations',
  );
  if (fields.includes('saved')) {
    check(
      e.saved &&
        Array.isArray(e.saved.tabs) &&
        e.saved.tabs.every((t) =>
          equal(Object.keys(t).sort(), [
            'defaults',
            'headers',
            'id',
            'name',
            'page',
            'rows',
            'runs',
          ]),
        ),
      'Missing or unexpected workspace evidence',
    );
  }
  if (capturesControls.has(op))
    check(
      e.buttons &&
        e.private &&
        Array.isArray(e.visible) &&
        e.visible.every((name) => typeof name === 'string' && name.length <= 300) &&
        Object.values(e.buttons).every(
          (flags) =>
            Array.isArray(flags) &&
            flags.length === 2 &&
            flags.every((x) => typeof x === 'boolean'),
        ),
      'Malformed accessible control state',
    );
}

// Describe the replayed observations. Do not copy free-form text, error
// details, editor contents or headers from the running application into a
// report. All included cells, hosts and statuses have independent checks.
function describe(run, events, host, seen) {
  const observations = [];
  const statuses = new Set();
  const actions = new Set(events.map((e) => e.event));
  for (const e of events) {
    if (e.event === 'pick') observations.push(e.target);
    if (e.event === 'blocked') observations.push('Both disabled actions tried');
    if (
      e.event === 'submit' ||
      e.event === 'refresh' ||
      e.event === 'released' ||
      e.event === 'cancel'
    ) {
      for (const label of e.visible)
        if (Object.values(messages).includes(label) || label === unavailable(run.library))
          statuses.add(label);
    }
    if (e.event === 'connected') observations.push(e.command.alias + '.' + e.command.table);
    if (e.event === 'preview') observations.push('Explorer cells ' + e.rows.flat().join(', '));
    if (e.event === 'mask') observations.push(e.field + ' ' + e.states.join(' → '));
    if (e.event === 'trust')
      observations.push(e.handshakes.length + ' handshakes with ' + e.handshakes[0]);
    if (e.event === 'reflection') observations.push(e.count + ' reflected access denials');
    if (e.event === 'report')
      observations.push('Allowlisted report and clipboard match, with delivery unavailable');
    if (e.event === 'private-review')
      observations.push(e.notice + ' with ' + e.versions.length + ' safe versions');
    if (e.event === 'review') observations.push('Reviewed ' + e.alias + ' before execution');
    if (e.event === 'clipboard') observations.push(e.target + ' copied ' + e.size + ' bytes');
    if (e.event === 'preferences') observations.push(e.mode);
    if (e.event === 'expire') observations.push('Expired grant ' + e.issued);
    if (e.event === 'schema')
      observations.push(e.columns.length + ' columns in the selected diagram table');
    if (e.event === 'chart')
      observations.push(
        e.surface.split(',').slice(0, 2).join(',') + ' with ' + e.bars.length + ' nonzero bars',
      );
    if (e.event === 'compare')
      observations.push(
        'Modified/unchanged ' + e.snapshots.map((s) => s.counts.slice(2).join('/')).join(' → '),
      );
    if (e.event === 'export')
      observations.push(
        e.independent.length - 1 + ' CSV rows after ' + e.commits.length + ' publication',
      );
  }
  for (const q of run.queries) {
    if (equal(q.headers, keys)) {
      const sum = q.rows.reduce((total, r) => total + Number(r[1]), 0);
      observations.push(
        q.rows.length + ' ordered rows totaling ' + sum + ' with final revenue ' + q.rows.at(-1)[1],
      );
    } else
      observations.push(
        q.name + ' returned ' + q.headers.map((name, i) => name + '=' + q.rows[0][i]).join(', '),
      );
  }
  if (run.reference) observations.push('Web order ' + run.reference.join(' → '));
  if (actions.has('unavailable')) observations.push('The detached table was unavailable');
  if (actions.has('pending'))
    observations.push('Both previous button positions tried while pending');
  if (actions.has('escape')) observations.push('Add data dismissed to editor');
  if (run.id === 'remote.url-policy')
    observations.push(
      events.filter((e) => e.event === 'field' && e.buttons.Connect[0]).length + ' accepted URLs',
    );
  const observed =
    run.mode +
    ' on ' +
    host.display +
    '. ' +
    [...new Set(observations)].join('. ') +
    '. ' +
    [...statuses].join(' ');
  const servers = [...new Set(run.requests.map((r) => r[1]))].join(', ');
  const responses = [...new Set(run.requests.map((r) => r[5]))].map(
    (code) => code + ' × ' + run.requests.filter((r) => r[5] === code).length,
  );
  const traffic = run.requests.length
    ? servers + ' returned ' + responses.join(', ') + '.'
    : 'No loopback requests.';
  const effects =
    traffic +
    ' ' +
    events.filter((e) => e.event === 'quit').length +
    ' clean process exits, ' +
    run.sources.size +
    ' saved identities and ' +
    events.filter((e) => ['disconnect', 'detach'].includes(e.event)).length +
    ' explicit disconnects. ' +
    'Fixture hashes unchanged, profile and log scans clean. ' +
    seen.size +
    ' bound captures.' +
    (run.provenance ? ' ' + run.provenance : '');
  return { status: 'passed', observed: observed.trim(), effects };
}

export function verifyRemoteTrace(id, events, platform, binary, artifacts) {
  check(
    (remoteIds.includes(id) || Object.hasOwn(outOfScope, id)) &&
      ['linux-x11', 'linux-wayland'].includes(platform) &&
      checkDigest(binary),
    'Unknown or blocked remote procedure, platform or binary',
  );
  const steps = plan(id);
  const mode = steps.find((s) => s.input.op === 'launch').input.mode;
  const run = {
    id,
    mode,
    library: id.startsWith('library-probe.') ? id.split('.')[1] : undefined,
    records: [],
    action: id.split('.')[2],
    prior: 0,
    launches: 0,
    active: 'Remote',
    tabs: new Map(),
    sources: new Map(),
    live: new Set(),
    draft: null,
    requests: [],
    queries: [],
    attempts: [],
    failures: [],
    server: null,
    policy: 'online',
  };
  const seen = new Set();
  function artifact(name, digest) {
    const bytes = artifacts.get(name);
    check(
      bytes && !seen.has(name) && checkDigest(digest) && sha256(bytes) === digest,
      'Missing, reused or mismatched remote artifact ' + name,
    );
    // The shared report validator also decodes every PNG and verifies CRCs.
    if (name.endsWith('.png'))
      check(
        bytes.length > 256 &&
          bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
          bytes.toString('ascii', 12, 16) === 'IHDR' &&
          bytes.subarray(-8).toString('hex') === '49454e44ae426082',
        'Invalid remote frame',
      );
    seen.add(name);
    return bytes;
  }
  let host,
    launch,
    interrupted = false;
  const require = (ok, msg) => checkObserved(run, msg, ok);
  for (const [i, e] of events.entries()) {
    const command = steps[i]?.input;
    check(
      command && Number.isSafeInteger(e.ns) && e.ns > run.prior,
      'Non-monotonic or extra remote event',
    );
    if (e.event === 'interrupted') {
      check(
        i === events.length - 1 &&
          e.step === i &&
          e.operation === command.op &&
          /^(?:\w*Error|TimeoutExpired)$/.test(e.reason) &&
          equal(Object.keys(e).sort(), [
            'detail',
            'event',
            'files',
            'ns',
            'operation',
            'reason',
            'requests',
            'step',
          ]),
        'Invalid remote interruption',
      );
      if (run.server) {
        const cleanup = e.detail?.cleanup;
        require(cleanup?.pid === run.server &&
          cleanup?.code === 0 &&
          (id !== wizard.legacy ||
            cleanup.removed === true), 'Interrupted Quack server or database not cleaned up');
      }
      if (e.requests.length) verifyRoutes(run, e, command);
      for (const [name, digest] of Object.entries(e.files)) {
        if (seen.has(name))
          check(digest === sha256(artifacts.get(name)), 'Edited interruption capture');
        else artifact(name, digest);
      }
      if (!run.legacyFailure || command.op !== 'connected')
        run.failures.push('Interrupted at ' + command.op + ' (step ' + i + ', ' + e.reason + ')');
      interrupted = true;
      break;
    }
    check(
      e.event === command.op && equal(e.command, command),
      'Unexpected remote input at step ' + i + ' of ' + id,
    );
    checkShape(run, e, command);
    verifyRoutes(run, e, command);
    apply(run, command, steps[i].expect, e);
    observeServer(run, e, id);
    if (command.op === 'launch') {
      if (id === 'access.tls') {
        const cert = new X509Certificate(artifact('fixture.crt', e.certificate));
        check(
          cert.verify(cert.publicKey) &&
            cert.checkHost('files.test') === 'files.test' &&
            cert.checkHost('mismatch.test') === undefined &&
            cert.checkIP('127.0.0.1') === '127.0.0.1',
          'Unverified TLS hostname fixture',
        );
      }
      check(
        !launch &&
          e.binary === binary &&
          Number.isSafeInteger(e.pid) &&
          e.pid > 0 &&
          e.arch === 'x86_64' &&
          platform === 'linux-' + e.display &&
          e.os.startsWith('Linux ') &&
          e.cpu.trim().length > 0 &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(e.driver) &&
          e.pid !== run.pid,
        'Wrong installed executable, process or display',
      );
      const current = installedHost(e, e, platform);
      check(!host || equal(current, host), 'Mixed installed hosts');
      host = current;
      launch = e;
      run.pid = e.pid;
      checkInputs(run, e, id);
      if (run.library) {
        check(run.install && run.policy === 'offline', 'Expected offline installed launch');
        run.install.launches.push({ pid: e.pid, missing: run.install.hidden });
      }
      run.launches++;
      if (mode.startsWith('quack')) require(run.server > 0, 'No CLI server');
    } else if (command.op === 'quit') {
      check(launch && e.exit === 0 && e.driver === launch.driver, 'Unexpected remote process exit');
      require(!e.lock &&
        e.clean === true &&
        e.issues === 0 &&
        checkDigest(e.workspace) &&
        checkDigest(e.database) &&
        equal(
          e.inputs,
          run.inputs,
        ), 'Credential leak, server error, retained lock or changed input');
      launch = null;
    } else if (['install', 'hide', 'restore', 'uninstall'].includes(command.op)) {
      check(!launch && run.library, 'Unexpected change to installation');
      checkInstall(run, command, e);
    } else if (command.op === 'extension') check(!launch, 'Changing a live installation');
    else
      check(
        launch ||
          (command.op === 'policy' &&
            command.mode === 'offline' &&
            run.launches === 1 &&
            steps[i - 1].input.op === 'quit' &&
            steps[i + 1].input.op === 'launch'),
        'Remote input outside the installed session',
      );
    if (run.extension !== undefined && ['launch', 'quit'].includes(e.event)) {
      require(equal(
        e.extension?.mapped,
        e.event === 'quit' && run.extension === approvedQuack ? [approvedQuack] : [],
      ) &&
        e.extension?.installed === true &&
        equal(e.extension?.cache, [obsoleteQuack]), 'Unreviewed or downloaded Quack extension');
    }
    if (e.event === 'query' || e.event === 'unavailable') verifyAttempt(run, e, command);
    if (e.event === 'query') verifyQuery(run, e, steps[i].expect);
    if (run.legacyFailure && command.op === 'submit') {
      require(e.visible.includes(
        'Quack request failed. Check the address and confirm the server supports Quack protocol 3.',
      ) &&
        !e.buttons.Disconnect &&
        !e.visible.includes('●   ' + quackName), 'Missing diagnostic or stale Quack connection');
    } else verifyControls(run, e, command, steps[i].expect);
    specific(run, e, command, steps[i].expect, artifact);
    checkSaved(run, e, command.op);
    if (command.frame) artifact(command.frame, e.frame);
    run.prior = e.ns;
  }
  check(
    interrupted || (!launch && events.length === steps.length),
    'Incomplete installed remote execution',
  );
  check(
    seen.has('frame.png') && artifacts.size === seen.size,
    'Missing frame or unbound remote artifacts',
  );
  if (!interrupted) {
    checkProtocol(run);
    if (run.library) run.provenance = verifyProvenance(run.library, binary, run.records);
    require(run.server === null, 'Quack service not stopped');
  }
  return {
    host,
    result: run.failures.length
      ? { status: 'failed', reason: run.failures.join(' | ') }
      : describe(run, events, host, seen),
  };
}

export function remoteResults(dir, platform, binary, ids = remoteIds) {
  const root = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(root)), new Set(ids), 'Installed remote evidence');
  const cases = [];
  let host;
  for (const id of ids) {
    const folder = join(root, id);
    const [header, ...events] = file(folder, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Mismatched remote trace ' + id,
    );
    const frames = new Map(
      readdirSync(folder)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, file(folder, name)]),
    );
    const verified = verifyRemoteTrace(id, events, platform, binary, frames);
    if (verified.host) {
      host ??= verified.host;
      check(equal(host, verified.host), 'Mixed installed remote hosts');
    }
    cases.push(verified.result);
  }
  check(host, 'No installed remote process observed on ' + platform);
  return { host, cases };
}
