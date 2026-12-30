import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { settingsIds, settingsInputs, verifySettingsTrace } from './settings-installed.mjs';
import { read, sha256 } from './source.mjs';

const version = 'v' + read('native/VERSION').trim();

// In-memory validator unit tests only. These synthetic steps contain no
// installed app images and are never written to a candidate directory.
const binary = sha256('unit test binary');
const platform = 'linux-x11';
const report = 'Report a bug';
const title = 'Report a Bug or Request a Feature';
const cancel = 'Cancel   Esc';
const editor = 'SQL editor';
const consent = 'I agree to send this report';
const submit = 'Submit Bug Report';
const reviewed = 'Review your report';
const context = 'Include technical context';
const email = 'Email for follow-up';
const origin = 'https://127.0.0.1:39991';
const receiverHeaders = { agent: 'curl/8.0.1', accept: '*/*', length: 0 };
const sql = 'SELECT 42 AS original';
const description = 'This is a test bug report with enough characters';
const address = 'synthetic@example.org';
const revised = 'A revised report after editing';
const success = 'Bug report submitted. Thank you for your feedback!';
const headerId = 'aae3281cf1cbd76f';
const releaseId = '1eef7cd952e941b8';
const prefs = {
  font_size: 14,
  font_weight: 400,
  wrap: true,
  minimap: false,
  high_contrast: false,
  format_on_run: false,
  run_current: false,
  lint: true,
  severity: 2,
  disabled: ['LINT_AM_004'],
  lines: 8,
};

function trace(id) {
  const input = settingsInputs([id])[id];
  const header = { id, platform, installedSha256: binary };
  const files = new Map();
  const events = [];
  const tabs = Object.entries(input.files)
    .filter(([name]) => name.endsWith('.sql'))
    .map(([name, text], index) => ({
      name: name.slice(0, -4),
      id: index + 2,
      kind: 'script',
      sql: text.replaceAll('\r\n', '\n'),
      endings: text.includes('\r\n') ? 'crlf' : '',
      rows: [],
      headers: [],
      versions: [],
    }));
  if (!tabs.length)
    tabs.push({
      name: 'Start',
      id: 1,
      kind: 'guide',
      sql: '',
      endings: '',
      rows: [],
      headers: [],
      versions: [],
    });
  const state = {
    tabs,
    prefs,
    active: tabs.length - 1,
    closed: [],
    sources: Object.keys(input.files)
      .filter((name) => name.endsWith('.csv'))
      .map((name) => [name.slice(0, -4), name]),
    remotes: 0,
    folders: 0,
    onboarded: false,
    seen_release: version,
    light: false,
    system_theme: false,
    proxy_url: '',
    proxy_manual: false,
  };
  const protection = {
    inputs: Object.fromEntries(Object.entries(input.files).map(([n, s]) => [n, sha256(s)])),
    other: input.managed
      ? { 'pondpilot.db': sha256('other db'), 'workspace.json': sha256('other') }
      : {},
    archives: {},
  };
  let pid = 0;
  for (const command of input.commands) {
    const event = {
      command: structuredClone(command),
      ns: (events.length + 1) * 100,
      view: ['PondPilot'],
      state: structuredClone(state),
      selected: [],
      focus: [],
      disabled: [],
      switches: {},
      headings: [],
      dialogs: 0,
      fields: {},
      boxes: {},
      window: [0, 0, 1260, 820],
      requests: [],
      links: [],
      scheme: 'default',
      stored: ['tabs', sql],
      dbBytes: 4096,
    };
    if (command.wait) {
      const label = command.wait.replace(/^\^/, '');
      event.view.push(label);
      if (label === editor) event.fields[editor] = tabs.at(-1).sql;
    }
    if (command.frame) {
      const data = Buffer.from('unit test ' + command.frame);
      event.frame = sha256(data);
      files.set(command.frame, data);
    }
    if (command.target) {
      event.target = command.target;
      const view = events.at(-1).view;
      if (!view.includes(command.target)) view.push(command.target);
    }
    if (command.op === 'point') {
      event.rect = [60, 755, 25, 26];
      event.point = [72, 768];
    }
    if (command.op === 'paste') {
      event.pasted = command.text.replace('$origin', origin).replace('$folder', '/test/' + id);
      event.fields[command.field] = event.pasted;
    }
    if (command.op === 'launch' || command.op === 'quit') {
      event.protected = structuredClone(protection);
      event.audit = { tables: 1, prices: 1, total: 60 };
    }
    if (command.op === 'launch') {
      Object.assign(event, {
        pid: ++pid,
        binary,
        arch: 'x86_64',
        display: 'x11',
        os: 'Linux 7',
        cpu: 'unit test',
        files: events.length ? [] : Object.keys(input.files),
        lock: true,
        origin,
      });
    }
    if (command.op === 'quit') {
      Object.assign(event, {
        pid,
        exit: 0,
        driver: 'libvulkan_lvp.so',
        lock: false,
        database: sha256('db'),
        workspace: sha256('document'),
      });
    }
    if (command.target === report) {
      event.view.push(
        cancel,
        'Category',
        'Description',
        email,
        context,
        'Review report',
        'UI Bug',
        'Crash / Error',
        'Performance',
        'Feature Request',
        'Data Issue',
        'Other',
      );
      event.switches[context] = true;
      event.selected.push('UI Bug');
      event.focus.push('Description');
      event.fields = { Description: '', [email]: '' };
      event.dialogs = 1;
    }
    if (command.target === cancel) {
      event.focus = [report];
      event.focusBox = [60, 755, 25, 26];
    }
    events.push(event);
  }
  const verify = () => verifySettingsTrace(id, header, events, files, platform, binary).result;
  return { header, input, files, events, verify };
}

function rejected(make, mutations) {
  const baseline = make().verify();
  assert.equal(baseline.status, 'passed', baseline.reason);
  for (const mutate of mutations) {
    const run = make();
    mutate(run.events, run);
    assert.equal(run.verify().status, 'failed', mutate.toString());
  }
}

test('settings inventory covers the exact pinned menus, controls and web cases with input-only commands', () => {
  const rows = (path) =>
    read('native/tests/' + path)
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((s) => s.split('\t'));
  const ids = [
    ...rows('coverage/menus.tsv').filter(([name]) => name.startsWith('settings.')),
    ...rows('coverage/controls.tsv').filter(([name]) =>
      /^nav\.(help|theme|release-offline|reopen-onboarding|report-(consent|send|unavailable))$/.test(
        name,
      ),
    ),
    ...rows('web-cases.tsv').filter(
      ([, , path]) =>
        /^tests\/integration\/(bug-report-modal|onboarding|settings|whats-new-modal)\//.test(
          path,
        ) || path === 'src/pages/settings-page/settings.config.ts',
    ),
  ].map(([id]) => id);
  assert.equal(ids.length, 41);
  assert.deepEqual([...settingsIds].sort(), ids.sort());
  for (const ids of [null, [], [headerId, headerId], ['constructor'], ['settings.unknown']])
    assert.throws(() => settingsInputs(ids));
  const inputs = settingsInputs();
  assert.deepEqual(Object.keys(inputs), settingsIds);
  for (const input of Object.values(inputs)) {
    assert.equal(input.commands[0].op, 'launch');
    assert.equal(input.commands.at(-1).op, 'quit');
    const frames = input.commands.filter((c) => c.frame).map((c) => c.frame);
    assert.ok(frames.includes('frame.png'));
    assert.equal(new Set(frames).size, frames.length);
    assert.doesNotMatch(
      JSON.stringify(input),
      /"(?:want|expect|expected|checked|selected|effects|observed|prefs|payload|status)":/,
    );
  }
  inputs[headerId].commands[1].target = 'Changed';
  assert.equal(settingsInputs([headerId])[headerId].commands[1].target, report);
});

test('rejects wrong binary, display, action, target, point, time, capture, lock and missing shutdown', () => {
  for (const mutate of [
    (r) => (r.header.installedSha256 = sha256('different')),
    (r) => (r.events[0].binary = sha256('other')),
    (r) => (r.events[0].display = 'wayland'),
    (r) => (r.events[1].command.op = 'click'),
    (r) => (r.events[1].target = 'Settings'),
    (r) => (r.events[1].point[1] += 150),
    (r) => (r.events[2].ns = r.events[1].ns),
    (r) => r.events.splice(1, 1),
    (r) => r.files.set('frame.png', Buffer.from('different')),
    (r) => r.files.set('unused.png', Buffer.from('extra')),
    (r) => r.files.clear(),
    (r) => r.events.at(-1).pid++,
    (r) => (r.events.at(-1).lock = true),
    (r) => r.events.pop(),
  ]) {
    const run = trace(headerId);
    mutate(run);
    assert.throws(run.verify, mutate.toString());
  }
  const run = trace(headerId);
  const { ns, command, frame } = run.events[1];
  run.events.splice(1, 3, {
    ns,
    command,
    frame,
    name: 'frame.png',
    interrupted: 'failed input',
    partial: {},
  });
  assert.match(run.verify().reason, /interrupted/);
});

test('report defaults and Cancel depend on live focus, exactly one dialog, draft isolation and no I/O', () => {
  rejected(
    () => trace(headerId),
    [
      (events) => (events[1].dialogs = 2),
      (events) => (events[1].selected = ['Crash / Error']),
      (events) => (events[1].fields[email] = address),
      (events) => (events[1].switches[context] = false),
      (events) => (events[1].view = events[1].view.filter((name) => name !== 'Data Issue')),
      (events) => events[1].view.push(title),
      (events) => (events[2].focus = [editor]),
      (events) => (events[2].focusBox = [12, 645, 24, 25]),
      (events) => events[2].links.push('https://example.org'),
      (events) => events[2].requests.push({ method: 'POST' }),
      (events) => events[2].stored.push('consent'),
      (events) => events[2].stored.push('copied ' + description),
      (events) => events[2].stored.push('post to ' + origin + '/reports'),
      (events) => (events.at(-1).state.tabs[0].sql = 'SELECT 13'),
      (events) => (events.at(-1).protected.inputs['Original.sql'] = sha256('changed')),
    ],
  );
});

function delivery() {
  const run = trace('nav.report-send');
  const attempts = [];
  const initial = [
    'UI Bug',
    'Reporter\n' + address,
    description,
    'Technical context\nPondPilot ' +
      version +
      ' · Desktop · Linux\nWindow  1260 × 820\n' +
      'Tabs  1     Scripts  1     Tabs with errors  0\nData sources  0',
  ];
  const anonymous = ['UI Bug', 'Reporter\nAnonymous', revised];
  const response = (ns, success) => ({ ns, status: 200, data: { success } });
  for (const event of run.events) {
    const { op, target } = event.command;
    const blocks = attempts.length ? anonymous : initial;
    if (target === context) event.switches[context] = false;
    if (target === 'Review report' || target === consent) {
      event.view.push(
        reviewed,
        consent,
        submit,
        'The following report will go to ' + origin + '/reports',
        ...blocks,
      );
      event.dialogs = 1;
      event.switches[consent] = target === consent;
      if (target !== consent) event.disabled = [submit];
    }
    if (target === submit) {
      const body = JSON.stringify({
        slackPayload: {
          blocks: blocks.map((text, i) => ({
            type: i ? 'section' : 'header',
            text: { type: 'plain_text', text },
          })),
        },
      });
      attempts.push({
        ns: event.ns - 40,
        method: 'POST',
        path: '/reports',
        host: new URL(origin).host,
        ...receiverHeaders,
        length: Buffer.byteLength(body),
        contentType: 'application/json',
        headers: ['accept', 'content-length', 'content-type', 'host', 'user-agent'],
        body,
        response: attempts.length === 2 ? null : response(event.ns - 10, attempts.length === 0),
      });
      if (attempts.length === 2) {
        event.view.push(reviewed, submit, consent, 'Edit   Esc');
        event.dialogs = 1;
        event.focus = ['Edit   Esc'];
        event.disabled = [submit];
        event.switches[consent] = false;
      } else if (attempts.length === 3) {
        event.view.push(reviewed, 'Close   Esc');
        event.dialogs = 1;
        event.focus = ['Close   Esc'];
      }
    }
    if (target === 'Close') {
      event.view.push('Sending your report…');
      event.focus = [report];
      event.focusBox = [60, 755, 25, 26];
    }
    if (op === 'release') {
      attempts.at(-1).response = response(event.ns - 5, true);
      event.fields = { Description: 'A brand new unsent draft' };
      event.view.push(title);
      event.dialogs = 1;
      event.focus = ['Description'];
    }
    event.requests = structuredClone(attempts);
  }
  return run;
}

test('only the exact approved report can be sent and a late response cannot replace a fresh draft', () => {
  rejected(delivery, [
    (events) => (events[4].switches[consent] = true),
    (events) => events[4].view.push(success),
    (events) => events[4].disabled.pop(),
    (events) => events[5].view.push(sql),
    (events) => events[5].stored.push('copied ' + description),
    (events) => events[5].stored.push('contact ' + address),
    (events) => (events[5].switches[consent] = false),
    (events) => events[5].requests.push(events[6].requests[0]),
    (events) => (events[6].requests[0].path = '/tracker'),
    (events) => events[6].requests[0].headers.push('authorization'),
    (events) => (events[6].requests[0].agent = sql),
    (events) => {
      const attempt = events[6].requests[0];
      attempt.body = attempt.body.replace('"text":"UI Bug"', '"text":"private","text":"UI Bug"');
      attempt.length = Buffer.byteLength(attempt.body);
    },
    (events) => (events[6].requests[0].body = JSON.stringify({ text: sql })),
    (events) => (events[6].requests[0].ns = events[5].ns),
    (events) => (events[6].requests[0].response.data.success = false),
    (events) => events[10].view.push('Technical context\nsecret'),
    (events) => (events[12].switches[consent] = true),
    (events) => (events[12].focus = ['Start guide']),
    (events) => events[12].view.push(success),
    (events) => (events[13].switches[consent] = false),
    (events) => (events[14].requests.at(-1).response = events[18].requests.at(-1).response),
    (events) => (events[14].focus = []),
    (events) => events[15].view.push(success),
    (events) => (events[18].fields.Description = ''),
    (events) => (events.at(-1).requests[1].body = 'altered'),
  ]);
});

function exported() {
  const run = trace('settings.export-queries');
  const saved = { kind: 'save', content: run.events[0].state.tabs[1].sql, time: '123' };
  for (const event of run.events.slice(1))
    event.state.tabs[1].versions.push(structuredClone(saved));
  run.events[2].focus.push('Search settings');
  run.events[3].selected.push('Saved Data');
  run.events[3].view.push('Database size   4.0 KiB', 'Saved Data');
  const replace = (files) => {
    const bytes = Buffer.from(
      zipSync(Object.fromEntries(Object.entries(files).map(([n, data]) => [n, strToU8(data)]))),
    );
    const digest = sha256(bytes);
    run.files.set('queries.zip', bytes);
    run.events.find((e) => e.command.archive).archive = digest;
    for (const event of run.events.slice(7))
      if (event.protected) event.protected.archives['queries.zip'] = digest;
  };
  replace(run.input.files);
  return { ...run, replace };
}

test('host opens ZIP contents independently and rejects damaged SQL, names, history or external files', () => {
  rejected(exported, [
    (_events, run) => run.replace({ ...run.input.files, 'extra.sql': 'other' }),
    (_events, run) =>
      run.replace({
        ...run.input.files,
        'Résumé.sql': run.input.files['Résumé.sql'].replace('\r', ''),
      }),
    (_events, run) =>
      run.replace({
        ...run.input.files,
        '東京.sql': run.input.files['東京.sql'].replace('東京', '大阪'),
      }),
    (_events, run) =>
      run.replace({
        'resume.sql': run.input.files['Résumé.sql'],
        '東京.sql': run.input.files['東京.sql'],
      }),
    (events) => (events.at(-1).audit.total = 0),
    (events) => (events.at(-1).protected.other['pondpilot.db'] = sha256('modified')),
    (events) => (events.at(-1).protected.archives = {}),
    (events) => events.at(-1).state.tabs[1].versions.pop(),
    (events) => events[4].state.tabs[0].versions.push({ kind: 'run' }),
  ]);
});

function releases() {
  const run = trace(releaseId);
  const { events, input } = run;
  for (const e of events.slice(1)) e.state.onboarded = true;
  for (const e of events.slice(3, 6)) e.state.seen_release = 'v0.0.0';
  events[4].dialogs = 1;
  events[4].view.push(
    'Bundled release notes · Online source: ' + origin,
    'PondPilot on your desktop',
    'Got it!',
    'View all releases',
  );
  const target = events[5];
  // The first entry is a release of the web app.
  const [web, ...listed] = input.feed.map((f) => ({
    ...f,
    tag_name: f.tag_name.replace('desktop-', ''),
  }));
  assert.equal(web.tag_name, 'v9.0.0');
  const versions = listed.map((f) => f.tag_name + '   ·   New    ' + f.published_at.slice(0, 10));
  target.dialogs = 1;
  target.view.push(
    "What's New",
    ...versions,
    listed[0].name,
    'Mock feature 1',
    'View v1.0.0 on GitHub',
  );
  target.selected = [versions[0]];
  const request = {
    ns: target.ns - 40,
    method: 'GET',
    path: '/repos/pondpilot/pondpilot/releases?per_page=50',
    ...receiverHeaders,
    host: new URL(origin).host,
    contentType: null,
    headers: ['accept', 'host', 'user-agent'],
    body: '',
    response: { ns: target.ns - 20, status: 200, data: input.feed },
  };
  for (const e of events.slice(5)) e.requests.push(structuredClone(request));
  return run;
}

test('release evidence binds the opt-in request to the pinned feed, selection, badges and seen marker', () => {
  rejected(releases, [
    (events) => events[4].requests.push(events[5].requests[0]),
    (events) => (events[4].view = events[4].view.filter((n) => !n.includes(origin))),
    (events) => (events[5].requests[0].path += '&query=private'),
    (events) => events[5].requests[0].headers.push('cookie'),
    (events) => (events[5].requests[0].response.data[1].name = 'different'),
    (events) => events[5].view.push('v9.0.0   ·   New    2025-01-15'),
    (events) => (events[5].selected = []),
    (events) => (events[5].view = events[5].view.map((n) => n.replace('New', 'Old'))),
    (events) => events[5].view.push('Initial feature'),
    (events) => (events[5].state.seen_release = version),
    (events) => (events.at(-1).state.seen_release = 'v0.0.0'),
  ]);
});

function proxy() {
  const run = trace('settings.cors-proxy');
  const { events } = run;
  const receiver = (path, ns) => ({
    ns: ns - 40,
    method: 'GET',
    path,
    host: new URL(origin).host,
    ...receiverHeaders,
    body: '',
    headers: ['accept', 'host', 'user-agent'],
    contentType: null,
    response: null,
  });
  const reply = (e) => ({ ns: e.ns - 20, status: 200, data: { status: 'ok' } });
  const pending = receiver('/pending/health', events[6].ns);
  const accepted = receiver('/new/health', events[9].ns);
  for (const [i, e] of events.entries()) {
    if (e.target === 'Settings') e.focus = ['Search settings'];
    if (e.target === 'Remote Databases') {
      e.view.push('Remote Databases');
      e.selected = ['Remote Databases'];
    }
    if (i >= 6) {
      if (i === 8) pending.response = reply(e);
      e.requests.push(structuredClone(pending));
    }
    if (i >= 9) {
      accepted.response ??= reply(e);
      e.requests.push(structuredClone(accepted));
    }
    if (i >= 10) e.state.proxy_url = origin + '/new';
  }
  events[8].fields['Trusted proxy URL'] = origin + '/new';
  events[8].view.push('Discard changes');
  events[16].fields['Trusted proxy URL'] = origin + '/new';
  events[12].focus = [editor];
  return run;
}

test('a proxy test cannot transfer approval across edits, submit credentials or persist an unsaved URL', () => {
  rejected(proxy, [
    (events) => events[4].requests.push(events[6].requests[0]),
    (events) => (events[6].requests[0].path = '/new/health'),
    (events) => (events[6].requests[0].response = events[8].requests[0].response),
    (events) => events[8].view.push('Proxy is healthy'),
    (events) => events[9].requests[1].headers.push('authorization'),
    (events) => (events[9].requests[1].accept = sql),
    (events) => (events[9].requests[1].body = sql),
    (events) => (events[10].state.proxy_url = ''),
    (events) => (events[16].fields['Trusted proxy URL'] = origin + '/unsaved'),
    (events) => (events.at(-1).state.proxy_manual = true),
  ]);
});

function databaseClear() {
  const run = trace('settings.database-storage');
  for (const [i, e] of run.events.entries()) {
    if (i >= 2) e.state.prefs.font_weight = 700;
    if (i >= 12) {
      e.dbBytes = 1024;
      if (e.audit) e.audit = { tables: 0, prices: 0, total: null };
    }
    if (e.target === 'Settings') e.focus = ['Search settings'];
    if (e.target === 'Bold') e.selected = ['Bold'];
    if (e.target === 'Saved Data') e.selected = ['Saved Data'];
    if (e.target === 'Saved Data' || e.target === 'Cancel') {
      e.view.push('Persistent', 'Database size   ' + (i >= 12 ? '1.0' : '4.0') + ' KiB');
    }
    if (e.target === 'Cancel') e.focus = ['Clear Database'];
    if (e.target === 'Close   Esc') e.focus = [editor];
    if (e.command.op === 'reset')
      Object.assign(e, {
        owner: sha256('before'),
        replacement: sha256('after'),
        lock: true,
        journals: [],
      });
    if (e.target) e.view.push(e.target);
  }
  return run;
}

test('database clearing requires a clean reset and independently confirms both sides of Cancel', () => {
  rejected(databaseClear, [
    (events) => (events[3].dbBytes = 8192),
    (events) => (events[5].focus = ['Clear all']),
    (events) => (events[7].audit.prices = 0),
    (events) => (events[8].state.prefs.font_weight = 400),
    (events) => (events[8].state.prefs.high_contrast = true),
    (events) => (events[12].replacement = events[12].owner),
    (events) => (events[12].lock = false),
    (events) => events[12].journals.push('workspace.reset'),
    (events) => (events[14].dbBytes = 4096),
    (events) => (events[16].audit.tables = 1),
    (events) => (events[17].state.tabs[0].sql = ''),
    (events) => (events.at(-1).state.sources = []),
    (events) => (events.at(-1).protected.inputs['input.csv'] = sha256('replaced')),
    (events) => (events.at(-1).protected.other['workspace.json'] = sha256('replaced')),
  ]);
});

function appearance() {
  const run = trace('settings.appearance');
  const search = 'Search settings';
  const names = ['Appearance', 'SQL Editor', 'SQL Linting', 'Appearance'];
  const headings = ['Theme', 'SQL Editor Font', 'SQL Linting'];
  for (const [i, event] of run.events.entries()) {
    if (i === 1 || i === 8) event.focus = [editor];
    if (i >= 2 && i < 8) event.focus = [search];
    if (i === 7) event.fields[search] = '';
    if (i >= 3 && i <= 6) {
      event.source = ':1.12';
      event.selected = [names[i - 3]];
      event.headings = i === 3 ? headings : [headings[i - 3] ?? headings[0]];
      event.view.push(...event.headings, ...event.selected);
      const spoken = i === 6 ? ['SQL Editor', 'Appearance'] : [names[i - 3]];
      event.announcements = spoken.map((text, j) => ({
        source: event.source,
        ns: event.ns - 2 + j,
        text,
      }));
    }
  }
  return run;
}

test('keyboard navigation requires matching live announcements and hands focus back to the SQL editor', () => {
  rejected(appearance, [
    (events) => (events[3].headings = ['Theme']),
    (events) => (events[4].selected = ['SQL Linting']),
    (events) => (events[4].focus = ['SQL Editor']),
    (events) => (events[4].announcements[0].source = ':1.44'),
    (events) => (events[5].announcements[0].ns = events[4].ns),
    (events) => events[6].announcements.reverse(),
    (events) => (events[7].fields['Search settings'] = 'Appearance'),
    (events) => (events[8].focus = ['Settings']),
    (events) => (events.at(-1).state.prefs.wrap = false),
  ]);
});

test('theme claims require a matching host preference, window palette and visible label bounds', () => {
  // In-memory color swatches for the host-side pixel check, never emitted as screenshots.
  function swatch(background, foreground) {
    const width = 850;
    const height = 550;
    const data = Buffer.alloc(width * height * 4, Buffer.from(background + 'ff', 'hex'));
    for (let i = 0; i < 10; i++) {
      const start = ((20 + i) * width + 20) * 4;
      data.fill(Buffer.from(foreground + 'ff', 'hex'), start, start + 4 * 10);
    }
    return PNG.sync.write({ width, height, data });
  }
  const light = swatch('fdfdfd', '212328');
  const dark = swatch('242b35', 'fdfdfd');
  function theme() {
    const run = trace('settings.theme');
    let scheme = 'default';
    let selected = 'Dark';
    for (const e of run.events) {
      const { op, target, value, frame, measure } = e.command;
      if (op === 'scheme') scheme = value;
      if (['System', 'Light', 'Dark'].includes(target)) selected = target;
      e.scheme = scheme;
      e.state.system_theme = selected === 'System';
      e.state.light = e.state.system_theme ? scheme === 'prefer-light' : selected === 'Light';
      e.window = [0, 0, 850, 550];
      e.selected = [selected];
      e.view.push(selected);
      if (target === 'Settings') e.focus = ['Search settings'];
      if (target === 'Close   Esc') e.focus = [editor];
      if (frame) {
        e.view.push(measure[0]);
        e.boxes[measure[0]] = [10, 10, 44, 30];
        const bytes = e.state.light ? light : dark;
        e.frame = sha256(bytes);
        run.files.set(frame, bytes);
      }
    }
    return run;
  }
  rejected(theme, [
    (events) => (events[3].scheme = 'prefer-dark'),
    (events) => (events[3].boxes.Theme = [50, 50, 44, 30]),
    (events) => (events[3].window[0] += 20),
    (events, run) => {
      // The host is light but a manual Dark override is active.
      events[6].frame = sha256(light);
      run.files.set('override-dark.png', light);
    },
    (events) => (events.at(-1).state.system_theme = false),
  ]);
});
