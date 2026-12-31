import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAccessTrace, accessInputs } from './access-installed.mjs';
import { verifyWorkspaceTrace, workspaceInputs } from './workspace-installed.mjs';
import { sha256 } from './source.mjs';

const binary = sha256('candidate');
const platform = 'linux-x11';
const driver = 'libvulkan_lvp.so';
const owner = sha256('writer');
const launch = {
  pid: 31,
  binary,
  os: 'Linux 6.12',
  arch: 'x86_64',
  cpu: 'test CPU',
  display: 'x11',
};

function recording(id, verify) {
  const header = { id, installedSha256: binary, platform };
  const events = [];
  const files = new Map();
  function emit(event, body) {
    events.push(structuredClone({ event, ...body, ns: String(events.length + 1) }));
  }
  function frame(name, pid) {
    const bytes = Buffer.from('image-' + name);
    files.set(name, bytes);
    emit('frame', { name, sha256: sha256(bytes), ...(pid && { pid, driver }) });
  }
  function validate(mutations) {
    const run = (trace) => verify(id, trace.header, trace.events, trace.files, platform, binary);
    const original = { header, events, files };
    assert.equal(run(original).result.status, 'passed');
    for (const mutate of [
      ({ header }) => (header.platform = 'linux-wayland'),
      ({ get }) => (get('launch').binary = sha256('previous')),
      ({ get }) => (get('frame').ns = '1'),
      ({ files }) => files.set('frame.png', Buffer.from('substituted')),
      ({ files }) => files.set('extra.png', Buffer.alloc(1)),
      ({ events }) => events.pop(),
      ...mutations,
    ]) {
      const trace = structuredClone(original);
      mutate({
        ...trace,
        get: (type, index = 0) => trace.events.filter((e) => e.event === type)[index],
      });
      assert.throws(() => run(trace), Error, String(mutate));
    }
  }
  return { emit, frame, validate };
}

test('installed access requires successful SQL and two observable denials without file or network side effects', () => {
  const id = 'access.default';
  assert.deepEqual(accessInputs([id]), { [id]: 'default' });
  assert.throws(() => accessInputs(['other']));
  const { emit, frame, validate } = recording(id, verifyAccessTrace);
  const cwd = '/fixture/x11-access';
  const path = cwd + '/inputs/access.default/A.csv';
  const url = 'http://127.0.0.1:8345/orders.csv';
  const inputs = { 'A.csv': { bytes: 6, sha256: sha256('id\n71\n') } };
  emit('launch', {
    ...launch,
    cwd,
    owner,
    driver,
    lock: true,
    files: ['Start.sql'],
    arguments: [cwd + '/Start.sql'],
    inputs,
  });
  emit('sql', {
    tab: 2,
    sql: 'SELECT 42 AS answer',
    error: null,
    headers: ['answer'],
    rows: [['42']],
    total: 1,
  });
  const denied = (target, error) =>
    emit('sql', {
      tab: 2,
      sql: "SELECT id FROM read_csv('" + target + "')",
      error,
      headers: [],
      rows: [],
      total: 0,
    });
  denied(path, 'Line 1, statement 1\nPermission Error: Cannot access file "' + path + '"');
  frame('file.png');
  denied(url, 'Access is restricted. Check the endpoint and allowed paths.');
  frame('frame.png');
  emit('denials', { url, requests: [], watch: { paths: [path], events: [] } });
  emit('observed', {
    stage: 'unapproved',
    pid: 31,
    owner,
    lock: true,
    sources: [],
    tabs: [2],
    handles: [],
    aliases: [],
  });
  emit('quit', {
    pid: 31,
    lock: false,
    owner: false,
    exit: 0,
    inputs,
    folders: [],
    sources: [],
    database: sha256('db'),
    workspace: sha256('ws'),
  });
  emit('finish', { seed: 'SELECT 99 AS unexecuted', inputs, locked: false, owner: false });
  validate([
    ({ get }) => (get('sql').rows[0][0] = '41'),
    ({ get }) => (get('sql', 1).error = 'File is missing'),
    ({ get }) => (get('sql', 2).tab = 3),
    ({ get }) => get('denials').requests.push('GET'),
    ({ get }) => get('denials').watch.events.push(['A.csv', 32]),
    ({ get }) => get('observed').handles.push(path),
    ({ get }) => (get('observed').owner = sha256('different writer')),
    ({ get }) => (get('quit').inputs['A.csv'].sha256 = sha256('modified')),
  ]);
});

test('installed workspace checks the paused controls, draft identity, process lifetime and result after reopen', () => {
  const id = '036cbc4140923918';
  assert.deepEqual(workspaceInputs([id]), { [id]: 'startup' });
  assert.throws(() => workspaceInputs(['other']));
  const { emit, frame, validate } = recording(id, verifyWorkspaceTrace);
  const first = 'SELECT 11 AS original';
  const draft = 'SELECT 275 AS before_ready';
  const state = {
    version: 1,
    active: 1,
    tabs: [first, draft].map((sql, i) => ({
      id: String(i + 3),
      sql,
      runs: 0,
      headers: [],
      rows: [],
    })),
  };
  const document = { state, pid: 31, owner, locked: true, request: false };
  emit('launch', { ...launch, files: ['Original.sql'], boundary: 'pondpilot.db' });
  emit('early', document);
  for (const enabled of [false, true]) {
    emit(enabled ? 'ready' : 'waiting', {
      paused: !enabled,
      buttons: ['Run all', 'Run current'].map((name) => ({ name, enabled, sensitive: enabled })),
    });
    if (!enabled) frame('opening.png', 31);
  }
  emit('hydrated', document);
  emit('exit', { pid: 31, code: 0, locked: false });
  emit('launch', { ...launch, pid: 32, files: [], boundary: null });
  emit('restored', { ...document, pid: 32, owner: sha256('next writer') });
  frame('frame.png', 32);
  Object.assign(state.tabs[1], { runs: 1, headers: ['before_ready'], rows: [['275']] });
  emit('query', { pid: 32, state });
  emit('exit', { pid: 32, code: 0, locked: false });
  emit('finish', { input: first, owner: false, request: false, locked: false });
  validate([
    ({ get }) => (get('waiting').buttons[1].sensitive = true),
    ({ get }) => (get('ready').buttons[0].name = 'Run current'),
    ({ get }) => (get('early').state.tabs[1].runs = 1),
    ({ get }) => (get('hydrated').owner = sha256('different writer')),
    ({ get }) => (get('restored').owner = owner),
    ({ get }) => (get('restored').state.tabs[1].id = '77'),
    ({ get }) => (get('query').state.tabs[1].rows = [['0']]),
    ({ get }) => (get('query').pid = 31),
    ({ get }) => (get('finish').request = true),
  ]);
});
