import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { provenanceFixture } from './provenance-fixture.mjs';
import { verifyProvenance } from './provenance.mjs';
import {
  quackReference,
  remoteBlocked,
  remoteIds,
  remoteInputs,
  remoteResults,
  verifyRemoteTrace,
} from './remote-installed.mjs';
import { read as readSource, root, sha256 } from './source.mjs';

const joined = 'connector.https-private.join';
const denied = 'connector.https-private.denied';
const platform = 'linux-x11';
const binary = sha256('unit test executable');
const driver = 'libvulkan_lvp.so';
const alias = 'finance_test';
const url = 'https://files.test/private.duckdb';
const source = {
  kind: 'file',
  alias,
  url,
  auth: 'bearer',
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
const inputs = {
  'Local.sql': sha256('SELECT 1 AS waiting'),
  'Remote.sql': sha256('SELECT 0 AS waiting'),
  'ids.csv': sha256('i\n0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n'),
  'numbers.csv': sha256('number\n7\n8\n'),
  'numbers.json': sha256('[{"number":7},{"number":8}]'),
  ...Object.fromEntries(
    [
      'sales.duckdb',
      'updated.duckdb',
      'orders.parquet',
      'lake.ducklake',
      'snapshot.avro',
      'manifest.avro',
      'catalog.json',
      'ducklake-01a2b3f7-b3f9-78e5-9c83-d7ecbd45efe5.parquet',
    ].map((name) => [name, sha256(name)]),
  ),
};
const tab = (name, id) => ({
  id,
  name,
  runs: [],
  defaults: { catalog: '', schema: '', search_path: '' },
  page: 0,
  headers: [],
  rows: [],
});
const ok = [true, false],
  off = [false, false];
const controls = (visible = [], buttons = {}, masked = {}) => ({
  buttons,
  visible,
  private: masked,
});
const forbidden = () => ({ 'Test connection': off, Connect: off });
const privateField = (value) => ({ 'Bearer token': value });
const request = (method, status) => [
  'https',
  'files.test',
  method,
  '/private.duckdb',
  'bearer',
  status,
];
const sales = Array.from({ length: 10 }, (_, i) => [String(i), String(5 * i)]);
const tls = 'access.tls';
const redaction = 'access.redaction';
function certificate(mismatch = false) {
  const san = 'subjectAltName=IP:127.0.0.1,DNS:files.test' + (mismatch ? ',DNS:mismatch.test' : '');
  return execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-subj',
      '/CN=files.test',
      '-addext',
      san,
      '-keyout',
      devNull,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
}
let tlsCertificate;

// A small observation built independently from the host validator. No installed
// archive is needed to exercise the replay and evidence rejection paths.
function recording(id = joined) {
  const commands = remoteInputs([id])[id];
  const flat = id.startsWith('remote.flat-');
  const path = '/data/numbers.' + id.split('-').at(-1);
  const remote = flat
    ? { ...source, alias: 'probe', url: 'http://127.0.0.1:18080' + path, auth: 'none' }
    : source;
  const read = (method, status) =>
    flat ? ['http', '127.0.0.1', method, path, 'anonymous', status] : request(method, status);
  const state = {
    active: 'Remote',
    remotes: [],
    previews: [],
    sources: ['ids'],
    tabs: [tab('Local', 2), tab('Remote', 3)],
  };
  const saved = () => structuredClone(state);
  const frame = readFileSync(join(root, 'public/assets/pwa-icons/192.png'));
  const artifacts = new Map([['frame.png', frame]]);
  if (id === tls) artifacts.set('fixture.crt', (tlsCertificate ??= certificate()));
  let launches = 0;
  let wrongHost = false;
  let policy = 'online';
  let linked = false;
  const csv = Buffer.from([['i', 'revenue'], ...sales].map((row) => row.join(',')).join('\n'));
  const observations = commands.map((command, index) => {
    const event = { event: command.op, command, ns: index + 1, requests: [] };
    if (command.frame) {
      artifacts.set(command.frame, frame);
      event.frame = sha256(frame);
    }
    switch (command.op) {
      case 'launch':
        if (id === tls) event.certificate = sha256(artifacts.get('fixture.crt'));
        return {
          ...event,
          binary,
          driver,
          arch: 'x86_64',
          display: 'x11',
          pid: 82 + launches,
          cpu: 'CPU',
          os: 'Linux 6.15',
          server: null,
          inputs: { ...inputs },
          files: launches++ ? [] : ['ids.csv', 'Local.sql', 'Remote.sql'],
          saved: saved(),
        };
      case 'switch':
        state.active = command.name;
        return { ...event, target: command.name, saved: saved() };
      case 'query': {
        const t = state.tabs.find((tab) => tab.name === state.active);
        const probe = command.sql.includes('count(*)');
        const local = state.active === 'Local';
        const headers = local ? ['marker'] : probe ? ['n'] : flat ? ['sum(number)'] : ['i', 'revenue'];
        const rows = local ? [['731']] : probe ? [['0']] : flat ? [['15']] : structuredClone(sales);
        const rendered = rows
          .map((cells, i) => [String(i + 1), [...cells]])
          .filter((_, i) => i < 5 || i === 7);
        Object.assign(t, {
          headers,
          rows,
          runs: [...t.runs, sha256(command.sql)],
          defaults: {
            catalog: 'pondpilot',
            schema: 'main',
            search_path: 'pondpilot.main,memory.main',
          },
        });
        return {
          ...event,
          sql: command.sql,
          target: 'Run all',
          tab: t.id,
          name: state.active,
          recent: String(index),
          headers,
          rows,
          columns: [...headers],
          rendered,
          grid:
            'Result grid. ' +
            (local || probe || flat ? '1 row. 1 column.' : '10 rows. 2 columns.') +
            ' Use arrow keys to select a cell.',
        };
      }
      case 'unavailable': {
        const t = state.tabs.find((tab) => tab.name === state.active);
        t.runs.push(sha256(command.sql));
        return {
          ...event,
          sql: command.sql,
          target: 'Run all',
          tab: t.id,
          name: t.name,
          recent: String(index),
          catalog: true,
          position: 'Line 1, statement 1',
        };
      }
      case 'preview':
        state.previews.push(4);
        return {
          ...event,
          database: '›  probe',
          parent: 'Schema actions for "probe"."main"',
          target: 'data',
          headers: ['number'],
          rows: [['7'], ['8']],
          tab: 4,
          grid: 'Result grid. 2 rows. 1 column.',
          requests: [read('HEAD', 200)],
        };
      case 'open':
        return {
          ...event,
          targets: ['Add data source'],
          at: [580, 375],
          ...controls(['Add files']),
        };
      case 'pick':
        return {
          ...event,
          target: 'Files & URLs',
          at: [625, 254],
          ...controls(['Files & URLs'], forbidden()),
        };
      case 'field':
        if (command.name === 'url') wrongHost = command.text.includes('mismatch.test');
        return {
          ...event,
          field:
            command.name === 'url'
              ? 'https://files.example.com/orders.duckdb'
              : 'Name for SQL queries',
          value: command.text,
          ...controls([], forbidden(), id === tls && !wrongHost ? privateField('Empty') : {}),
        };
      case 'select':
        return {
          ...event,
          target: 'Bearer',
          ...controls([], { Bearer: [true, true], ...forbidden() }, privateField('Empty')),
        };
      case 'secret':
        return {
          ...event,
          field: 'Bearer token',
          ...controls([], { 'Test connection': ok, Connect: ok }, privateField('Hidden')),
        };
      case 'policy':
        policy = command.mode;
        return { ...event, policy };
      case 'submit': {
        const result = { ...event, target: command.button, pending: false, completed: false };
        if (policy === 'denied' || policy === 'reflect')
          return {
            ...result,
            requests: [request('HEAD', 403), request('GET', 403)],
            ...controls(
              ['Access denied. Check your credentials and permissions.'],
              policy === 'reflect' ? { 'Test connection': off, Reconnect: off } : forbidden(),
              privateField('Empty'),
            ),
          };
        if (wrongHost)
          return {
            ...result,
            ...controls(
              ['TLS verification failed. Check the certificate and host name.'],
              { 'Test connection': ok, Connect: ok },
              privateField('Hidden'),
            ),
          };
        if (command.button === 'Test connection')
          return {
            ...result,
            requests: [request('HEAD', 200), request('GET', 206)],
            ...controls(
              ['Connection test passed.'],
              { 'Test connection': ok, Connect: ok },
              privateField('Hidden'),
            ),
          };
        return {
          ...result,
          requests: [read('HEAD', 200), read('GET', 206)],
          ...controls(['Connected. Tables are available in the explorer.'], {
            Refresh: ok,
            Disconnect: ok,
          }),
        };
      }
      case 'trust':
        return {
          ...event,
          handshakes: [wrongHost ? 'mismatch.test' : 'files.test'],
          saved: saved(),
        };
      case 'reflection':
        return { ...event, count: 2, clean: true, saved: saved() };
      case 'private-sql':
        return {
          ...event,
          notices: [
            'Session only',
            'This query contains connection details and stays in this session.',
            'Remove credentials from SQL. Enter them here for this session.',
            'Remove connection secrets before sharing.',
            'Remove connection secrets from Remote before export.',
          ],
          withheld: true,
          headers: [],
          prior: true,
          clean: true,
        };
      case 'report': {
        const fields = ['UI Bug', 'Reporter\nAnonymous', 'Connection test returned an error.'];
        const context = [
          'Technical context',
          'PondPilot v' + readSource('native/VERSION').trim() + ' · Desktop · Linux',
          'Window  1280 × 800',
          'Tabs  2     Scripts  2     Tabs with errors  0',
          'Data sources  2',
          'csv (connected)  1',
          'remote · Files & URLs (disconnected)  1',
        ].join('\n');
        artifacts.set('report.png', frame);
        return {
          ...event,
          actions: ['Report a bug', 'Review report', 'Copy report', 'Edit report', 'Cancel   Esc'],
          fields,
          size: [1280, 800],
          report: sha256(frame),
          copy: sha256([...fields, context].join('\n\n')),
          context: sha256(context),
          unavailable: true,
          sending: false,
          clean: true,
        };
      }
      case 'private-review':
        return {
          ...event,
          notice: 'Private edits omitted',
          manual: true,
          withheld: true,
          content: 'SELECT 42 AS previous',
          headers: [],
          versions: [['manual', 'SELECT 42 AS previous']],
          clean: true,
        };
      case 'blocked':
        return {
          ...event,
          at: [
            [417, 569],
            [496, 569],
          ],
          saved: saved(),
          ...controls(
            ['Offline'],
            { 'Test connection': off, Reconnect: off },
            privateField('Empty'),
          ),
        };
      case 'back':
        return { ...event, target: '←  Back', ...controls(['Add files']) };
      case 'inspect':
        return { ...event, saved: saved(), ...controls(['Add files']) };
      case 'connected':
        state.remotes.push(remote);
        linked = true;
        return {
          ...event,
          saved: saved(),
          ...controls(
            [command.table, '●  Connected    ·    Direct    ·    1 database'],
            { Refresh: ok, Disconnect: ok },
          ),
        };
      case 'close':
        return {
          ...event,
          target: 'Close',
          ...controls(state.remotes.map((r) => (linked ? '●   ' : '○   ') + r.alias)),
        };
      case 'manage':
        if (policy === 'offline')
          return {
            ...event,
            at: [468, 175],
            ...controls(
              ['Offline'],
              { 'Test connection': off, Reconnect: off },
              privateField('Empty'),
            ),
          };
        return {
          ...event,
          at: [468, 175],
          ...controls(['main.sales'], { Refresh: ok, Disconnect: ok }),
        };
      case 'export':
        artifacts.set('values.csv', csv);
        return {
          ...event,
          button: 'Export…',
          format: 'CSV',
          destination: 'values.csv',
          action: 'Export',
          export: sha256(csv),
          independent: structuredClone([['i', 'revenue'], ...sales]),
          commits: [128],
          stages: 0,
        };
      case 'disconnect':
        linked = false;
        return {
          ...event,
          targets: ['Disconnect', 'Disconnect'],
          confirm: 'Disconnect this source?',
          ...controls(
            ['Disconnected. Re-enter credentials to reconnect.'],
            { Reconnect: off },
            privateField('Empty'),
          ),
        };
      case 'quit':
        return {
          ...event,
          driver,
          exit: 0,
          lock: false,
          saved: saved(),
          server: null,
          inputs: { ...inputs },
          clean: true,
          issues: 0,
          workspace: sha256('workspace'),
          database: sha256('database'),
        };
      default:
        throw Error('Unknown unit fixture step ' + command.op);
    }
  });
  const find = (op) => observations.find((e) => e.event === op);
  const replay = () => verifyRemoteTrace(id, observations, platform, binary, artifacts).result;
  return { find, observations, artifacts, replay };
}

test('198 connector procedures, two access checks and five library probes have unique input-only commands', () => {
  const ids = [...remoteIds, ...Object.keys(remoteBlocked)];
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, 205);
  assert.equal(ids.filter((id) => id.startsWith('library-probe.')).length, 5);
  assert.deepEqual(ids.filter((id) => id.startsWith('access.')).sort(), [
    'access.redaction',
    'access.tls',
  ]);
  assert.equal(ids.filter((id) => id.startsWith('connector.')).length, 169);
  assert.equal(ids.filter((id) => /^[a-f0-9]{16}$/.test(id)).length, 6);
  assert.equal(ids.filter((id) => id.startsWith('duck.')).length, 6);
  assert.equal(ids.filter((id) => id.startsWith('remote.')).length, 17);
  assert.equal(Object.keys(remoteBlocked).length, 10);
  assert.ok(Object.keys(remoteBlocked).every((id) => id.includes('motherduck')));
  const commands = remoteInputs(remoteIds);
  for (const [id, steps] of Object.entries(commands)) {
    assert.ok(
      steps.some((c) => c.frame === 'frame.png'),
      id,
    );
    assert.equal(
      steps.filter((c) => c.op === 'launch').length,
      steps.filter((c) => c.op === 'quit').length,
      id,
    );
    for (const step of steps) {
      for (const key of [
        'expect',
        'headers',
        'rows',
        'observed',
        'status',
        'outcome',
        'authorization',
        'password',
        'token',
      ]) {
        assert.ok(!Object.hasOwn(step, key), id);
      }
      if (step.op === 'secret') assert.deepEqual(Object.keys(step).sort(), ['name', 'op', 'part']);
    }
  }
  assert.throws(() => remoteInputs([]));
  assert.throws(() => remoteInputs([joined, joined]));
  assert.throws(() => remoteInputs(['duck.motherduck']));
  assert.throws(() => remoteInputs(['not-a-procedure']));
  commands[joined][0].mode = 'changed';
  assert.equal(remoteInputs([joined])[joined][0].mode, 'https-private');
});

test('each package probe reads both fresh installs and attempts a launch with its own module missing', () => {
  for (const library of ['avro', 'httpfs', 'iceberg', 'ducklake', 'quack']) {
    const id = 'library-probe.' + library;
    const steps = remoteInputs([id])[id];
    const lifecycle = steps
      .filter((s) =>
        ['install', 'launch', 'policy', 'quit', 'hide', 'restore', 'uninstall'].includes(s.op),
      )
      .map((s) => (s.op === 'policy' ? s.mode : s.op));
    const fresh = ['install', 'launch', 'online', 'quit', 'offline', 'launch', 'quit'];
    assert.deepEqual(lifecycle, [
      ...fresh,
      'uninstall',
      ...fresh,
      'hide',
      'launch',
      'quit',
      'restore',
      'uninstall',
    ]);
    assert.equal(
      steps.filter((s) => s.sql?.includes('sum(revenue)')).length,
      library === 'httpfs' ? 4 : 2,
    );
    assert.equal(
      steps.filter((s) => s.sql?.includes('read_avro(')).length,
      library === 'avro' ? 2 : 0,
    );
    const frames = steps.map((s) => s.frame).filter(Boolean);
    assert.equal(new Set(frames).size, frames.length);
    assert.ok(frames.includes('missing.png'));
  }
});

test('provenance ties each installed binary and mapped module to the package and installer checks', () => {
  const library = 'httpfs';
  function pair() {
    const records = provenanceFixture(library, binary, [
      [41, 42],
      [43, 44, 45],
    ]);
    const last = records[1].launches.at(-1);
    last.missing = true;
    delete last.mapped[records[1].dependency];
    return records;
  }
  const receipt = verifyProvenance(library, binary, pair());
  assert.match(receipt, /Unsigned local build/);
  assert.match(receipt, /DuckDB signed extension/);
  assert.match(receipt, /linux_amd64/);
  for (const mutate of [
    ([a, b]) => {
      b.instance = a.instance;
    },
    ([a, b]) => {
      b.launches[0].pid = a.launches[0].pid;
    },
    ([a]) => {
      delete a.launches[1].mapped[a.dependency];
    },
    ([a]) => {
      a.launches[1].mapped['lib/other.so'] = binary;
    },
    ([a]) => {
      a.launches[0].mapped['bin/pondpilot'] = sha256('changed');
    },
    ([a]) => {
      a.launches[0].mapped['lib/libduckdb.so'] = sha256('changed');
    },
    ([, b]) => {
      b.launches[2].mapped[b.dependency] = b.missing.restored;
    },
    ([, b]) => {
      b.missing = null;
    },
    ([, b]) => {
      b.missing.diagnostic = 'Failed';
    },
    ([, b]) => {
      b.missing.check = 1;
    },
    ([, b]) => {
      b.missing.restored = sha256('changed');
    },
    ([, b]) => {
      b.removed = false;
    },
    ([, b]) => {
      b.components += 'unknown';
    },
    ([a]) => {
      a.abi += 'unknown';
    },
    ([a]) => {
      a.sums = a.sums.replace(/^.+ {2}\.\/README\.md\n/m, '');
      a.manifest = sha256(a.sums);
    },
    ([a]) => {
      a.sums = a.sums.replace(/^.+ {2}\.\/install\.sh\n/m, '');
      a.manifest = sha256(a.sums);
    },
  ]) {
    const records = pair();
    mutate(records);
    assert.throws(() => verifyProvenance(library, binary, records), String(mutate));
  }
  assert.throws(() => verifyProvenance('avro', binary, pair()));
  assert.throws(() => verifyProvenance(library, binary, pair().slice(0, 1)));
});

test('web Quack attempts the pinned extension, repository and one pinned ATTACH retry', () => {
  const calls = quackReference();
  assert.equal(calls.length, 13);
  assert.match(calls[0], /^LOAD 'https:\/\/extensions\.duckdb\.org\/v2\.0\.1\//);
  assert.deepEqual(calls.slice(1, 10), [
    'FORCE INSTALL quack FROM core',
    'INSTALL quack FROM core',
    'FORCE INSTALL quack FROM core_nightly',
    'INSTALL quack FROM core_nightly',
    'FORCE INSTALL quack FROM community',
    'INSTALL quack FROM community',
    "FORCE INSTALL quack FROM 'https://community-extensions.duckdb.org'",
    "INSTALL quack FROM 'https://community-extensions.duckdb.org'",
    'LOAD quack',
  ]);
  assert.match(calls[10], /^ATTACH 'quack:127\.0\.0\.1:18080'/);
  assert.deepEqual(calls.slice(11), [calls[0], calls[10]]);
});

test('the host independently accepts successful authenticated joins and real permission denials', () => {
  for (const id of [joined, denied]) {
    const result = recording(id).replay();
    assert.equal(result.status, 'passed', result.reason);
    assert.ok(result.observed && result.effects);
    assert.match(result.effects, /files\.test returned/);
    if (id === joined)
      assert.match(result.observed, /10 ordered rows totaling 225 with final revenue 45/);
    if (id === denied) assert.match(result.observed, /Access denied/);
  }
});

test('strict replay rejects incomplete, reordered, unbound or mixed installed observations', () => {
  const tampering = [
    (r) => r.observations.pop(),
    (r) => r.observations.reverse(),
    (r) => (r.find('launch').binary = sha256('different binary')),
    (r) => (r.find('launch').display = 'wayland'),
    (r) => (r.find('launch').driver = 'other.so'),
    (r) => (r.find('launch').pid = -1),
    (r) => (r.find('submit').command.button = 'Test connection'),
    (r) => (r.find('submit').rawRequest = { sensitive: true }),
    (r) => delete r.find('quit').saved,
    (r) => (r.find('quit').exit = 1),
    (r) => r.artifacts.delete('frame.png'),
    (r) => {
      const frame = r.artifacts.get('frame.png').subarray(0, 300);
      r.artifacts.set('frame.png', frame);
      r.observations.find((e) => e.command.frame).frame = sha256(frame);
    },
    (r) => r.artifacts.set('extra.png', Buffer.from('unbound')),
    (r) => r.artifacts.set('values.csv', Buffer.from('unrelated')),
    (r) => (r.find('export').export = sha256('different CSV')),
  ];
  for (const mutate of tampering) {
    const r = recording();
    mutate(r);
    assert.throws(r.replay, undefined, String(mutate));
  }
});

test('unexpected origins, authorization, identities, result rows, exports and side effects cannot pass', () => {
  const tampering = [
    (r) => (r.find('launch').inputs['ids.csv'] = sha256('different ids')),
    (r) => (r.find('submit').requests[0][1] = 'proxy.test'),
    (r) => (r.find('submit').requests[0][2] = 'POST'),
    (r) => (r.find('submit').requests[0][3] = '/other.duckdb'),
    (r) => (r.find('submit').requests[0][4] = 'anonymous'),
    (r) => (r.find('submit').requests[0][5] = 403),
    (r) => (r.find('submit').requests[0][5] = 206),
    (r) => (r.find('submit').requests[1][5] = 200),
    (r) => r.find('open').requests.push(request('HEAD', 200)),
    (r) => (r.find('secret').private['Bearer token'] = 'exposed'),
    (r) => (r.find('secret').buttons.Proxy = ok),
    (r) => r.find('connected').visible.push('●   finance_test'),
    (r) => (r.find('connected').saved.remotes[0].access_token = 'unexpected'),
    (r) => (r.find('connected').saved.remotes[0].url = 'https://other.test/private.duckdb'),
    (r) => (r.find('query').rows[0][0] = '0'),
    (r) => (r.find('query').rendered[0][1][0] = '0'),
    (r) => (r.find('query').tab = 3),
    (r) => r.find('export').independent.pop(),
    (r) => r.find('export').commits.push(128),
    (r) => (r.find('export').stages = 1),
    (r) => {
      const csv = Buffer.from('i,revenue\n0,0');
      r.artifacts.set('values.csv', csv);
      r.find('export').export = sha256(csv);
    },
    (r) => r.find('disconnect').visible.push('●   finance_test'),
    (r) => (r.observations.findLast((e) => e.event === 'close').visible = ['●   finance_test']),
    (r) => (r.find('quit').clean = false),
    (r) => (r.find('quit').lock = true),
    (r) => (r.find('quit').issues = 1),
    (r) => (r.find('quit').saved.tabs[0].defaults.schema = 'different'),
    (r) => (r.find('quit').saved.tabs[0].rows = []),
    (r) => (r.find('quit').saved.tabs[1].runs = 99),
    (r) => r.find('quit').saved.tabs[1].runs.push(sha256('unobserved query')),
    (r) => r.find('quit').saved.tabs[1].runs.push(r.find('quit').saved.tabs[1].runs[0]),
    (r) => r.find('quit').saved.previews.push(32),
    (r) => (r.find('quit').inputs['sales.duckdb'] = sha256('modified')),
  ];
  for (const mutate of tampering) {
    const r = recording();
    mutate(r);
    assert.equal(r.replay().status, 'failed', String(mutate));
  }
});

test('only the observed post-disconnect attempt can add another run to the remote tab', () => {
  for (const id of ['remote.flat-csv', 'remote.flat-json']) {
    const good = recording(id);
    const result = good.replay();
    assert.equal(result.status, 'passed', result.reason);
    const digest = sha256(good.find('unavailable').sql);
    for (const mutate of [
      (r) => (r.find('unavailable').sql = 'SELECT 1'),
      (r) => (r.find('unavailable').tab = 2),
      (r) => (r.find('unavailable').name = 'Local'),
      (r) => {
        const first = r.observations.find((e) => e.event === 'query' && e.name === 'Remote');
        r.find('unavailable').recent = first.recent;
      },
      (r) => (r.find('unavailable').catalog = false),
      (r) => (r.find('unavailable').requests = r.find('preview').requests),
      (r) => r.find('quit').saved.tabs[0].runs.push(digest),
      (r) => r.find('quit').saved.tabs[1].runs.push(digest),
      (r) => {
        const runs = r.find('quit').saved.tabs[1].runs;
        [runs[0], runs[1]] = [runs[1], runs[0]];
      },
    ]) {
      const r = recording(id);
      mutate(r);
      assert.equal(r.replay().status, 'failed', String(mutate));
    }
  }
});

test('a failed connection must revoke private fields, and an interruption stays failed', () => {
  for (const mutate of [
    (r) => (r.find('submit').private['Bearer token'] = 'Hidden'),
    (r) => (r.find('submit').buttons.Connect = ok),
    (r) => (r.find('submit').requests = []),
    (r) => (r.find('submit').requests[0][5] = 200),
    (r) => r.find('submit').visible.push('●  Connected'),
    (r) => r.find('inspect').saved.remotes.push(source),
  ]) {
    const r = recording(denied);
    mutate(r);
    assert.equal(r.replay().status, 'failed', String(mutate));
  }
  const r = recording(denied);
  r.observations.splice(1, Infinity, {
    event: 'interrupted',
    ns: 2,
    step: 1,
    operation: 'switch',
    reason: 'AssertionError',
    detail: {},
    files: { 'frame.png': sha256(r.artifacts.get('frame.png')) },
    requests: [],
  });
  assert.equal(r.replay().status, 'failed');
});

test('each installed folder must have the requested header, display, case and binary', () => {
  const root = mkdtempSync(join(tmpdir(), 'remote-replay-'));
  try {
    const folder = join(root, 'artifacts', platform, joined);
    mkdirSync(folder, { recursive: true });
    const { observations, artifacts } = recording();
    const header = { id: joined, platform, installedSha256: binary };
    for (const [name, bytes] of artifacts) writeFileSync(join(folder, name), bytes);
    const log = (fields) =>
      writeFileSync(
        join(folder, 'input.log'),
        [{ ...header, ...fields }, ...observations].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
    const read = () => remoteResults(root, platform, binary, [joined]);
    log({});
    assert.equal(read().cases[0].status, 'passed');
    for (const changed of [
      { id: denied },
      { platform: 'linux-wayland' },
      { installedSha256: sha256('another executable') },
    ]) {
      log(changed);
      assert.throws(read);
    }
    log({});
    mkdirSync(join(root, 'artifacts', platform, 'extra'));
    assert.throws(read);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TLS requires a real hostname mismatch, no HTTP before verification and a valid retry', () => {
  const valid = recording(tls);
  assert.equal(valid.replay().status, 'passed', valid.replay().reason);
  const both = certificate(true);
  valid.artifacts.set('fixture.crt', both);
  valid.find('launch').certificate = sha256(both);
  assert.throws(valid.replay, /TLS hostname/);
  for (const mutate of [
    (r) => (r.find('trust').handshakes = []),
    (r) => r.find('trust').handshakes.push('files.test'),
    (r) => r.find('trust').saved.remotes.push(source),
    (r) => r.find('submit').requests.push(request('HEAD', 200)),
    (r) => (r.find('submit').visible = ['Connection test passed.']),
    (r) => (r.find('submit').buttons.Connect = off),
    (r) =>
      (r.observations.find((e) => e.event === 'field' && e.command.text === url).private[
        'Bearer token'
      ] = 'Hidden'),
    (r) => (r.observations.filter((e) => e.event === 'submit')[1].requests = []),
    (r) => (r.observations.filter((e) => e.event === 'trust')[1].handshakes = ['mismatch.test']),
  ]) {
    const sample = recording(tls);
    mutate(sample);
    assert.equal(sample.replay().status, 'failed', String(mutate));
  }
});

test('reflected authorization is excluded from reports, clipboard, SQL, history and restart', () => {
  const valid = recording(redaction).replay();
  assert.equal(valid.status, 'passed', valid.reason);
  for (const mutate of [
    (r) => (r.find('reflection').count = 0),
    (r) => (r.find('reflection').count = 3),
    (r) => (r.find('reflection').clean = false),
    (r) => r.find('private-sql').notices.shift(),
    (r) => (r.find('private-sql').headers = ['private']),
    (r) => (r.find('private-sql').clean = false),
    (r) => (r.find('report').context = sha256('extra context')),
    (r) => (r.find('report').copy = sha256('extra clipboard text')),
    (r) => (r.find('report').sending = true),
    (r) => r.find('report').actions.push('Submit Bug Report'),
    (r) => r.find('private-review').versions.push(['run', 'unexpected']),
    (r) => (r.find('private-review').manual = false),
    (r) => (r.find('private-review').withheld = false),
    (r) => (r.find('private-review').clean = false),
    (r) => (r.find('manage').private['Bearer token'] = 'Hidden'),
    (r) => (r.find('blocked').buttons.Reconnect = ok),
    (r) =>
      (r.observations.filter((e) => e.event === 'launch')[1].requests = [request('HEAD', 403)]),
  ]) {
    const sample = recording(redaction);
    mutate(sample);
    assert.equal(sample.replay().status, 'failed', String(mutate));
  }
});

test('a matching legacy CLI returning beta cannot stand in for a failed installed Quack query', () => {
  const id = '8993a13fdb226bdb';
  const commands = remoteInputs([id])[id];
  const { find, artifacts } = recording();
  artifacts.delete('values.csv');
  const server = {
    version: 'v1.5.2',
    pid: 41,
    code: 0,
    readiness: 'ok',
    beta: true,
    cli: 'e7d04a9ca6ef1b4cadb0fff5dad19b1995915e5881b91f861fc60b9d7564503b',
    quack: '1633c910a2d7d2779878e5c77e1ddd07091ea5c1dc6a38192e70e70395774f4a',
    httpfs: '5bbd48f552870be4353c5ffb5eea58c7e430a6f469e557c281708dbc6b33aef1',
  };
  const failure =
    'Quack request failed. Check the address and confirm the server supports Quack protocol 3.';
  const observations = [
    { ...find('launch'), server },
    find('open'),
    {
      target: 'Quack',
      at: [486, 300],
      ...controls(['Quack'], forbidden(), { 'Quack token': 'Empty' }),
    },
    { field: 'quack:localhost:9494', value: commands[3].text, ...controls([], forbidden()) },
    {
      target: 'No TLS (local)',
      ...controls([], { 'No TLS (local)': [true, true], ...forbidden() }),
    },
    { field: 'Name for SQL queries', value: 'quack_remote', ...controls([], forbidden()) },
    {
      field: 'Quack token',
      ...controls([], { 'Test connection': ok, Connect: ok }, { 'Quack token': 'Hidden' }),
    },
    {
      target: 'Connect',
      pending: false,
      completed: false,
      requests: [['http', '127.0.0.1', 'POST', '/quack', 'anonymous', 500]],
      ...controls([failure], { 'Test connection': ok, Connect: ok }, { 'Quack token': 'Hidden' }),
    },
  ].map((data, i) => ({
    requests: [],
    ...data,
    event: commands[i].op,
    command: commands[i],
    ns: i + 1,
  }));
  const cleanup = { code: 0, pid: 41, removed: true };
  observations.push({
    ns: 9,
    event: 'interrupted',
    step: 8,
    operation: 'connected',
    reason: 'RuntimeError',
    requests: [],
    files: { 'frame.png': sha256(artifacts.get('frame.png')) },
    detail: { cleanup },
  });
  const replay = () => verifyRemoteTrace(id, observations, platform, binary, artifacts).result;
  const result = replay();
  assert.equal(result.status, 'failed');
  assert.equal(
    result.reason,
    'Pinned Quack v1.5.2 returned HTTP 500 for the installed v2.0.1 client',
  );
  cleanup.removed = false;
  assert.match(replay().reason, /not cleaned up/);
  server.beta = false;
  assert.match(replay().reason, /did not return beta/);
  server.httpfs = sha256('wrong extension');
  assert.match(replay().reason, /Unverified legacy/);
});
