// Keep actions and observations separate. Only commands, input files and
// loopback fixtures cross the boundary into the private desktop.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { unzipSync } from 'fflate';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { file, installedHost } from './installed.mjs';
import { check, read, sameSet, sha256 } from './source.mjs';

const version = 'v' + read('native/VERSION').trim();
const editor = 'SQL editor';
const search = 'Search settings';
const spot = 'Search or go to…';
const welcome = 'Welcome to PondPilot';
const guide = 'Start data analysis with quick actions';
const alert = 'PondPilot ' + version + ' is here';
const notes = "What's New";
const load = 'Load online releases';
const online = '^Latest release notes';
const body = 'PondPilot on your desktop';
const reportTitle = 'Report a Bug or Request a Feature';
const reportButton = 'Report a bug';
const cancel = 'Cancel   Esc';
const close = 'Close   Esc';
const description = 'Description';
const email = 'Email for follow-up';
const review = 'Review report';
const reviewed = 'Review your report';
const context = 'Include technical context';
const consent = 'I agree to send this report';
const submit = 'Submit Bug Report';
const success = 'Bug report submitted. Thank you for your feedback!';
const failure = 'Delivery could not be confirmed. Check the connection or copy the report.';
const categories = ['UI Bug', 'Crash / Error', 'Performance', 'Feature Request', 'Data Issue', 'Other'];
const feedback = 'This is a test bug report with enough characters';
const revised = 'A revised report after editing';
const freshDraft = 'A brand new unsent draft';
const contact = 'synthetic@example.org';
const lint = 'Enable SQL linting';
const rule = 'LINT_AM_004   ×';
const aliasRule = 'LINT_AL_001   ×';
const sql = 'SELECT 42 AS original';
const script = { 'Original.sql': sql };
const scripts = { 'Résumé.sql': "SELECT 'été' AS label;\r\n", '東京.sql': "SELECT '東京' AS city;\n" };
const csv = { 'input.csv': 'id,region\n1,West\n2,East\n' };
const fileGrid = '^Result grid\\.';
const proxy = 'Trusted proxy URL';
const testProxy = 'Test Proxy Connection';
const archive = 'queries.zip';
const defaultPrefs = {
  font_size: 14, font_weight: 400, wrap: true, minimap: false, high_contrast: false, format_on_run: false,
  run_current: false, lint: true, severity: 2, disabled: ['LINT_AM_004'], lines: 8,
};

// The web fixture is also checked by the inventory source pin. Read its
// literals directly so neither endpoint invents a second release history.
const fixture = read('tests/integration/fixtures/base.ts').split('body: JSON.stringify([')[1].split(']),')[0];
const feed = [...fixture.matchAll(/body: '([^']+)',\s+tag_name: '([^']+)',\s+name: '([^']+)',\s+html_url: '([^']+)',\s+published_at: '([^']+)'/g)]
  .map(([, body, tag_name, name, html_url, published_at]) =>
    ({ body: body.replaceAll('\\n', '\n'), tag_name, name, html_url, published_at }));
check(equal(feed.map((item) => item.tag_name), ['v1.0.0', 'v0.9.0', 'v0.5.0']), 'Review pinned release feed');
// The app lists desktop releases only. Serve the same notes under its tags,
// next to a newer web release that must not show up.
const served = [
  { ...feed[0], tag_name: 'v9.0.0', name: 'v9.0.0', body: '- Web only' },
  ...feed.map((item) => ({ ...item, tag_name: 'desktop-' + item.tag_name, prerelease: true })),
];
const details = ['Mock feature 1', 'Older feature', 'Initial feature'];
const webVersion = (i) => '^' + feed[i].tag_name.replaceAll('.', '\\.') + '   ·   New    ';

function step(op, args = {}, options = {}) {
  const { wait, frame, measure, save, requests, archive, seed, ...want } = options;
  const capture = measure ?? (want.mode ? [wait ?? 'Theme'] : undefined);
  const extras = Object.fromEntries(Object.entries({ wait, frame, measure: capture, save, requests, archive, seed })
    .filter(([, value]) => value !== undefined));
  return { command: { op, ...args, ...extras }, want };
}

const launch = (wait = editor, opts = {}) => step('launch', {}, { wait, ...opts });
const quit = step('quit');
const click = (target, opts) => step('click', { target }, opts);
const pointer = (target, opts) => step('point', { target }, opts);
const keys = (text, opts) => step('keys', { keys: text.split(' ') }, opts);
const focus = (target, opts) => step('focus', { target }, { focus: target, ...opts });
const paste = (field, text, opts) => step('paste', { field, text }, opts);
const scheme = (value, opts) => step('scheme', { value: 'prefer-' + value }, opts);
const restart = (wait = editor, opts) => [quit, launch(wait, opts)];
const shot = { frame: 'frame.png' };
const openSettings = click('Settings', { wait: search, focus: search });
const closeSettings = click(close, { wait: editor, focus: editor, hide: [search] });
const select = (name, opts) => click(name, { selected: [name], ...opts });
const openLint = [openSettings, select('SQL Linting', { wait: lint })];
const openStorage = [openSettings, select('Saved Data', { wait: 'Persistent', size: true })];
const throughSpot = (name, opts) => [
  keys('ctrl+k', { wait: spot, focus: spot }),
  paste(spot, name),
  keys('Return', opts),
];
const report = click(reportButton, { wait: reportTitle, focus: description, form: true });
const reviewReport = (opts) => click(review, { wait: reviewed, checked: { [consent]: false },
  disabled: [submit], ...opts });
const agree = click(consent, { checked: { [consent]: true }, enabled: [submit] });
const discard = click(cancel, { wait: editor, focus: reportButton, hide: [reportTitle] });
const sent = (count, opts) => click(submit, { requests: count, ...opts });
const title = { wait: notes, show: [body, 'Got it!', 'View all releases', load] };
const readNotes = click('Read Release Notes', { ...title, marker: 'v0.0.0' });
const done = click('Got it!', { wait: guide, hide: [alert, notes], save: true, marker: version });
const visit = (opts) => click(load, { wait: online, feed: 0, ...opts });
const privateFields = new Set(['report', 'consent', 'review', 'email', 'category', 'include_context', 'slackPayload']);
const guard = { report: false };
const receiver = { report: true };
const scenario = (files, steps, config = {}) => ({ files, ...config, steps: [...steps.flat(), quit] });
const workspace = (steps, config) => scenario(script, [launch(), ...steps], config);
const managed = (steps, files = scripts, config) => scenario(files, [launch(), ...steps], { managed: true, ...config });
const reportCase = (steps, config = receiver) => workspace([report, ...steps], config);
const upgrade = (steps, config = {}) => scenario({}, [
  launch(welcome, { hide: [alert] }), click('Get started', { wait: guide }), quit,
  launch(alert, { seed: 'v0.0.0', marker: 'v0.0.0', onboarded: true }), ...steps,
], config);
const browse = (...steps) => upgrade([readNotes, ...steps, done], { routes: ['accept'], feed: served });
const dismiss = (button, repeat, name) => upgrade([
  ...(repeat ? restart(alert, { marker: 'v0.0.0', frame: name + '-before.png' }) : []),
  click(button, { hide: [alert], marker: version, save: true, ...shot }),
  ...restart(guide, { hide: [alert, notes], marker: version }),
]);
const firstRun = (steps) => scenario({}, [
  launch(welcome, { show: ['Get started'], hide: [alert], onboarded: false, marker: version, ...shot }),
  click('Get started', { wait: guide, hide: [welcome, alert], save: true, onboarded: true, marker: version }),
  ...restart(guide, { hide: [welcome, alert], marker: version, onboarded: true }),
  ...steps,
]);
const probe = (value, note, opts) => [
  ...(value ? [paste(description, value)] : []),
  ...(note ? [paste(email, note)] : []),
  click(review, {
    ...shot, show: [reportTitle, opts], hide: [reviewed], fields: { [description]: value, [email]: note },
  }),
  discard,
];
const reporting = {
  aae3281cf1cbd76f: workspace([
    pointer(reportButton, { wait: reportTitle, focus: description, form: true, ...shot }),
    discard,
  ], receiver),
  '92fdc79dd2737863': reportCase([
    focus(categories[0], { ...shot, form: true }),
    ...[...categories.slice(1), description, email, context, 'For images or video, open GitHub Issues', review, cancel]
      .map((name) => keys('Tab', { focus: name })),
    keys('Return', { wait: editor, focus: reportButton }),
  ]),
  '4b1753cabb8f69c7': reportCase([
    select('Feature Request'), paste(description, feedback), paste(email, contact),
    click(context, { checked: { [context]: false } }), reviewReport(), agree,
    click('Edit report'), discard,
    click(reportButton, { form: true, ...shot }), discard,
  ]),
  '337b2181a4b704e5': reportCase(probe('', '', 'Description is required')),
  '29960b2d07b4ed19': reportCase(probe('short', '', 'Please provide a more detailed description (at least 10 characters)')),
  '29d57a7fffe3b289': reportCase(probe(feedback, 'invalid-email', 'Please enter a valid email address')),
  '88976c22fa5be10a': reportCase([
    ...categories.map((category, i) => select(category, { category, ...(i === 4 ? shot : {}) })),
    discard, report, discard,
  ]),
  'nav.report-consent': reportCase([
    paste(description, feedback), paste(email, contact), reviewReport({ payload: [feedback, contact], ...shot }),
    agree, click(consent, { checked: { [consent]: false }, disabled: [submit] }),
    click('Edit report'), discard, report, paste(description, feedback),
    reviewReport({ payload: [feedback] }), agree,
    click('Edit report', { focus: description, fields: { [description]: feedback } }),
    paste(description, revised),
    reviewReport({ payload: [revised], hide: [feedback], frame: 'revised.png' }),
    click('Edit report'), discard, ...restart(), report, discard,
  ]),
  'nav.report-unavailable': reportCase([
    paste(description, feedback), click(review, { wait: reviewed, show: ['^Sending is unavailable', 'Copy report',
      feedback, 'Reporter\nAnonymous', '^Technical context'],
      hide: [submit, consent, success], ...shot }), click('Edit report'), discard, ...restart(), report, discard,
  ], guard),
  'nav.report-send': reportCase([
    paste(description, feedback), paste(email, contact),
    reviewReport({ payload: [feedback, contact], frame: 'approved.png' }), agree,
    sent(1, { wait: success, hide: [reviewed], ...shot }),
    report, paste(description, revised), click(context, { checked: { [context]: false } }),
    reviewReport({ payload: [revised, null, false] }), agree,
    sent(2, { wait: failure, focus: 'Edit   Esc', disabled: [submit], checked: { [consent]: false }, frame: 'rejected.png' }),
    agree, sent(3, { wait: '^Sending your report', focus: close, frame: 'pending.png' }),
    click('Close', { wait: editor, focus: reportButton, show: ['Sending your report…'], hide: [success] }),
    report, paste(description, freshDraft),
    step('release', {}, { show: [reportTitle], focus: description, fields: { [description]: freshDraft }, frame: 'late.png' }), discard,
  ], { ...receiver, routes: ['accept', 'reject', 'delay'] }),
};

const releases = {
  '41fa73b5eed59fda': firstRun([
    click('Welcome tour', { wait: welcome, frame: 'tour.png' }), click('Get started', { wait: guide }),
  ]),
  '119eb824ef898d93': firstRun([]),
  'nav.reopen-onboarding': firstRun([
    click('Welcome tour', { wait: welcome, frame: 'tour.png' }), click('Get started', { wait: guide }),
    click('Release notes', { ...title, frame: 'notes.png' }), click('Got it!', { wait: guide }),
    ...restart(guide, { hide: [alert, welcome], marker: version, onboarded: true }),
  ]),
  c5f265376c3f2a2a: dismiss('Dismiss', true, 'close'),
  '6df88ac398294dc8': upgrade([click('Read Release Notes', { ...title, ...shot }), done]),
  b3f0478e7bd75542: dismiss('Cancel', true, 'cancel'),
  '3768be9b4da62d05': dismiss('Dismiss', false),
  '1eef7cd952e941b8': browse(visit(shot)),
  eec9104fefe79a54: browse(
    visit({ frame: 'latest.png' }), click(webVersion(1), { feed: 1, ...shot }),
    click(webVersion(2), { feed: 2, frame: 'oldest.png' }),
  ),
  bfe87ea4e693d849: browse(visit(shot), keys('Down', { feed: 1 }), keys('Up', { feed: 0 })),
  'nav.release-offline': upgrade([
    readNotes, click(load, { wait: '^Could not load releases', show: [body], marker: 'v0.0.0', ...shot }),
    click(close, { wait: alert, marker: 'v0.0.0', save: true }), ...restart(alert, { marker: 'v0.0.0' }),
    readNotes, visit({ frame: 'online.png' }), done,
  ], { feed: served, routes: ['offline', 'accept'] }),
};

const navigation = {
  '38d6910aad7e1359': workspace([
    ...throughSpot('Settings', { wait: search, focus: search, ...shot }), closeSettings,
  ]),
  '499a8f240f45262c': workspace([
    openSettings, ...throughSpot('New Query', { wait: editor, focus: editor, hide: [search], ...shot, save: true }),
  ]),
  f181f74c514579ee: workspace([
    openSettings, pointer(close, { wait: editor, focus: editor, hide: [search], ...shot }),
  ]),
  'nav.help': workspace([
    openSettings, click('Help & Support', { wait: 'GitHub Issues', ...shot }),
    click('Documentation'), click('GitHub Issues'), click('GitHub'), closeSettings,
    ...throughSpot('Keyboard Shortcuts', { wait: 'Search keyboard shortcuts', frame: 'shortcuts.png' }),
    keys('Escape'), keys('Escape', { wait: editor }),
  ]),
  'settings.appearance': managed([
    focus(editor), keys('ctrl+comma', { wait: search, focus: search }),
    paste(search, 'Appearance', { selected: ['Appearance'], heading: ['Theme', 'SQL Editor Font', 'SQL Linting'], ...shot }),
    keys('Down', { selected: ['SQL Editor'], heading: ['SQL Editor Font'], focus: search, announce: ['SQL Editor'] }),
    keys('Down', { selected: ['SQL Linting'], heading: ['SQL Linting'], focus: search, announce: ['SQL Linting'] }),
    keys('Up Up', { selected: ['Appearance'], announce: ['SQL Editor', 'Appearance'] }),
    keys('Escape', { fields: { [search]: '' } }),
    keys('Escape', { focus: editor, hide: [search] }),
  ]),
  'settings.remote-databases': managed([
    openSettings, select('Saved Data'), keys('ctrl+f', { focus: search }),
    paste(search, 'remote databases', { selected: ['Remote Databases'], heading: ['CORS Proxy'],
      show: ['^Automatic mode retries'], checked: { 'Manual mode': false }, ...shot }),
    keys('Tab Tab Tab', { focus: 'Remote Databases' }), keys('Return', { show: [testProxy] }),
    closeSettings,
  ]),
  'settings.cors-proxy': managed([
    openSettings, select('Remote Databases'),
    paste(proxy, 'http://invalid.example.org'), click(testProxy, { wait: '^Use a trusted HTTPS', frame: 'invalid.png' }),
    paste(proxy, '$origin/pending'), click(testProxy, { wait: 'Testing proxy connection…', requests: 1 }),
    paste(proxy, '$origin/new'), step('release', {}, { hide: ['Proxy is healthy'], fields: { [proxy]: '$origin/new' },
      show: ['Discard changes'], ...shot }),
    click(testProxy, { wait: 'Proxy is healthy', frame: 'healthy.png' }),
    click('Save proxy', { wait: 'Proxy URL saved', save: true, proxy: '$origin/new' }),
    paste(proxy, '$origin/unsaved'), closeSettings, ...restart(), openSettings,
    select('Remote Databases', { fields: { [proxy]: '$origin/new' }, hide: ['Discard changes'], proxy: '$origin/new' }),
  ], scripts, { routes: ['delay', 'accept'] }),
};


const lintCases = JSON.parse(read('native/tests/editor-cases.json'));
const alias = lintCases.find((c) => c.id === 'alias');
const suffix = lintCases.find((c) => c.id === 'suffix');
const lintFiles = { 'First.sql': alias.sql, 'Second.sql': suffix.sql };
const issues = '1 warning · 1 info';
const both = (name) => [
  click('First', { wait: name }), click('Second', { wait: name }),
];
const checking = (enabled, opts) => click(lint, { checked: { [lint]: enabled }, ...opts });
const noIssues = 'No problems';
const appearance = ['Theme', 'SQL Editor Font', 'SQL Linting'];
const savedSections = ['Export queries', 'Database Storage', 'Clear app data'];
const changePrefs = select('Bold', { save: true, prefs: { font_weight: 700 } });
const cancelDatabase = [
  click('Clear Database', { wait: 'Clear the PondPilot database?' }),
  click('Cancel', { wait: 'Persistent', focus: 'Clear Database', size: true }),
];
const cancelAll = [
  click('Clear all', { wait: 'Clear all PondPilot data?' }),
  click('Cancel', { wait: 'Persistent', focus: 'Clear all', size: true }),
];
const exportQueries = [
  click('Export All', { wait: 'Destination' }),
  paste('Destination', '$folder/queries.zip'),
  click('Save', { wait: 'Saved queries.zip', archive: true, frame: 'export.png' }),
];
const checkFont = (size, weight, name) => ({
  frame: name + '.png', prefs: { font_size: size, font_weight: weight }, save: true,
  measure: ['SELECT', 'FROM', 'LIMIT', 'Increase Text size', 'Bold', 'Regular'],
  font: size, selected: ['SQL Editor', weight === 400 ? 'Regular' : 'Bold'],
});
const preferences = {
  '92a83db078fa2a11': workspace([openSettings,
    select('SQL Linting', { ...shot, checked: { [lint]: true }, heading: ['SQL Linting'] })]),
  '02ed3c9c5c845f92': scenario(lintFiles, [
    launch(issues), ...openLint, checking(false), closeSettings,
    ...both(noIssues), openSettings, select('SQL Linting', {
      ...shot, checked: { [lint]: false }, hide: ['Severity filter'], prefs: { lint: false },
    }),
  ]),
  '0d36bfab206d7b2d': scenario(lintFiles, [
    launch(issues), ...openLint, select('Errors only'), closeSettings,
    ...both(noIssues), openSettings, select('SQL Linting', {
      ...shot, selected: ['SQL Linting', 'Errors only'], show: [rule], prefs: { severity: 0 },
    }),
  ]),
  '7e05a9d8bc34aef1': workspace([
    ...openLint, click(rule, { ...shot, hide: [rule, '^Disabled rules'], save: true, prefs: { disabled: [] } }),
    closeSettings, openSettings, select('SQL Linting', { hide: [rule, '^Disabled rules'], prefs: { disabled: [] } }),
  ]),
  'settings.sql-linting': managed([
    ...both(issues), ...openLint, checking(false), closeSettings, ...both(noIssues),
    ...openLint, checking(true), select('Errors only'), closeSettings, ...both(noIssues),
    ...openLint, select('All'), closeSettings, ...both(issues),
    click(issues, { wait: 'Disable rule', show: ['LINT_AL_001'], frame: 'rule.png' }),
    click('Disable rule', { save: true }), ...both('1 info'),
    ...restart('1 info', { prefs: { disabled: ['LINT_AM_004', 'LINT_AL_001'] } }), ...both('1 info'),
    ...openLint, click(aliasRule, { ...shot, hide: [aliasRule], save: true }),
    closeSettings, ...both(issues), ...restart(issues), ...both(issues),
  ], lintFiles),
  'settings.editor-font': managed([
    openSettings, select('SQL Editor', checkFont(14, 400, 'initial')),
    pointer('Increase Text size', checkFont(15, 400, 'larger')),
    closeSettings, focus(editor, { measure: [editor], frame: 'editor-larger.png', editorSize: 15 }),
    openSettings, select('SQL Editor'),
    pointer('Bold', checkFont(15, 700, 'bold')), closeSettings,
    focus(editor, { measure: [editor], frame: 'editor-bold.png', editorSize: 15 }),
    openSettings, select('SQL Editor', checkFont(15, 700, 'reopened')),
    focus('Increase Text size'), keys('Return', checkFont(16, 700, 'keyboard')),
    focus('Regular'), keys('Return', checkFont(16, 400, 'frame')), closeSettings,
    focus(editor, { measure: [editor], frame: 'editor-regular.png', editorSize: 16 }),
    ...restart(), openSettings, select('SQL Editor', checkFont(16, 400, 'restart')),
  ], script),
  'settings.saved-data': managed([
    openSettings, select('Saved Data', { ...shot, size: true, heading: savedSections,
      show: ['^Save all SQL scripts', '^Checkpoint writes pending', '^Permanently delete this workspace'] }),
    focus('Export All'), keys('Tab', { focus: 'Refresh size' }), keys('Tab', { focus: 'Checkpoint' }),
    keys('Tab', { focus: 'Clear Database' }), keys('Tab', { focus: 'Clear all' }), closeSettings,
  ]),
  'settings.export-queries': managed([
    keys('ctrl+s', { save: true }), ...openStorage, ...exportQueries,
    click(close, { wait: editor, ...shot }), ...restart(),
  ]),
  'settings.database-storage': managed([
    openSettings, changePrefs, select('Saved Data', { size: true, frame: 'original.png' }),
    ...cancelDatabase, closeSettings, ...restart(), ...openStorage,
    click('Clear Database', { wait: 'Clear the PondPilot database?' }),
    step('reset', { target: 'Clear database' }, { wait: editor, hide: ['Clear the PondPilot database?'], save: true }),
    openSettings, select('Saved Data', { ...shot, size: true }), closeSettings,
    ...restart(editor, { prefs: { font_weight: 700 } }),
  ], { ...csv, ...scripts }),
  'settings.clear-data': scenario({ ...scripts, ...csv }, [
    launch(fileGrid, { save: true, preview: true, frame: 'preview.png' }),
    click('東京', { wait: editor, save: true }),
    openSettings, changePrefs, select('Saved Data', { size: true }), ...exportQueries,
    ...cancelAll, closeSettings, ...restart(), ...openStorage,
    click('Clear all', { wait: 'Clear all PondPilot data?', frame: 'confirm.png' }),
    step('reset', { target: 'Clear app data' }, { wait: welcome, save: true, ...shot }),
    ...restart(welcome, { hide: [alert], onboarded: false, frame: 'cleared.png' }),
  ], { managed: true }),
  fb7ef08e07aaca74: managed([
    openSettings, select('Appearance', { heading: appearance }), select('SQL Editor', { show: ['Text style'] }),
    select('SQL Linting', { show: [lint, rule] }), select('Remote Databases', { show: ['CORS Proxy', testProxy] }),
    select('Saved Data', { heading: savedSections, size: true, ...shot }),
    ...cancelDatabase, ...cancelAll, closeSettings, ...restart(editor),
  ], { ...csv, ...scripts }),
};

const repaint = (mode, name, opts) => ({ mode, frame: name + '.png', ...opts });
const themes = {
  'settings.theme': managed([
    openSettings, select('System'), scheme('light', repaint('light', 'follow-light')),
    select('Dark', repaint('dark', 'dark')), scheme('dark', repaint('dark', 'dark-host')),
    scheme('light', repaint('dark', 'override-dark')), select('Light', repaint('light', 'light')),
    scheme('dark', repaint('light', 'override-light')), select('System', repaint('dark', 'system')),
    scheme('light', repaint('light', 'frame')), closeSettings, ...restart(editor, repaint('light', 'after')),
    openSettings, scheme('dark', repaint('dark', 'restored', { selected: ['System'] })),
  ]),
  'nav.theme': scenario({ 'Series.sql': 'SELECT i AS id, i * 2 AS amount FROM range(4) t(i)', ...csv }, [
    launch(fileGrid, { save: true, preview: true }),
    openSettings, select('Light', repaint('light', 'light')),
    click(close, { wait: fileGrid, preview: true, ...repaint('light', 'file-light') }),
    click('Series', { wait: editor, ...repaint('light', 'sql-light') }),
    click('Run all', { wait: '^Result grid\\.' }), click('Chart', { wait: '^.+ chart,', ...repaint('light', 'chart-light') }),
    ...throughSpot('Explore schema', { wait: '^Schema diagram,', measure: ['^Table .*prices.*, 2 columns'],
      ...repaint('light', 'schema-light') }),
    ...throughSpot('New Comparison', { wait: 'Configure comparison', ...repaint('light', 'comparison-light') }),
    ...throughSpot('Start guide', { wait: guide, ...repaint('light', 'guide-light') }),
    click('Welcome tour', { wait: welcome, ...repaint('light', 'dialog-light') }), click('Get started'),
    openSettings, select('Dark', repaint('dark', 'dark')), click(close, { wait: guide }),
    click('Welcome tour', { wait: welcome, ...repaint('dark', 'dialog-dark') }),
    click('Get started', { wait: guide, ...repaint('dark', 'guide-dark') }),
    keys('ctrl+shift+Tab', { wait: 'Configure comparison', ...repaint('dark', 'comparison-dark') }),
    keys('ctrl+shift+Tab', { wait: '^Schema diagram,', measure: ['^Table .*prices.*, 2 columns'],
      ...repaint('dark', 'schema-dark') }),
    keys('ctrl+shift+Tab', { wait: fileGrid, preview: true, save: true, ...repaint('dark', 'file-dark') }),
    keys('ctrl+shift+Tab', { wait: '^.+ chart,', ...repaint('dark', 'chart-dark') }),
    ...restart(editor, repaint('dark', 'dark-restored')), openSettings,
    select('System'), scheme('light', repaint('light', 'system-light')), scheme('dark', repaint('dark', 'frame')),
    closeSettings, ...restart(editor, repaint('dark', 'system-restored')),
  ], { managed: true }),
};

const procedures = { ...navigation, ...reporting, ...releases, ...preferences, ...themes };
export const settingsIds = Object.keys(procedures);

export function settingsInputs(ids = settingsIds) {
  check(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length,
    'Missing or duplicate installed settings case');
  return structuredClone(Object.fromEntries(ids.map((id) => {
    check(Object.hasOwn(procedures, id), 'Unknown installed settings case ' + id);
    const { steps, ...input } = procedures[id];
    return [id, { ...input, commands: steps.map((s) => s.command) }];
  })));
}


const hash = (value) => /^[a-f0-9]{64}$/.test(value);
const active = (state) => state.tabs[state.active];
const matches = (target, actual) => target.startsWith('^') ? new RegExp(target, 'u').test(actual) : target === actual;
const shows = (event, target) => event.view.some((name) => matches(target, name));
const scriptsIn = (state) => state.tabs.filter((t) => t.kind === 'script');
const original = (tab) => ({
  id: tab.id, name: tab.name, kind: tab.kind, sql: tab.sql, endings: tab.endings,
});
const originText = (value, origin) => value.replaceAll('$origin', origin);
const observed = (event, label) => {
  const value = event.view.find((name) => matches(label, name));
  check(value !== undefined, 'Missing ' + label);
  return value;
};
const project = 'https://github.com/pondpilot/pondpilot';
const urls = new Map([
  ['Documentation', project + '/blob/main/README.md'], ['GitHub Issues', project + '/issues'], ['GitHub', project],
]);

function sizeLabel(bytes) {
  check(Number.isSafeInteger(bytes) && bytes > 0, 'Missing managed database size');
  if (bytes < 1024) return bytes + ' B';
  const n = Math.floor(Math.log2(bytes) / 10);
  return (Math.trunc(bytes * 10 / (1024 ** n)) / 10).toFixed(1) + ' ' +
    ['KiB', 'MiB', 'GiB', 'TiB'][n - 1];
}

function form(event, category) {
  const required = [cancel, 'Category', description, email, context, review, ...categories];
  check(event.dialogs === 1 && event.view.filter((x) => x === reportTitle).length === 1 &&
    required.every((name) => shows(event, name)) &&
    equal(event.selected.filter((name) => categories.includes(name)), [category]) &&
    event.fields[description] === '' && event.fields[email] === '' &&
    event.switches[context] === true && !shows(event, consent) &&
    !shows(event, reviewed) && !shows(event, submit) && !shows(event, editor),
  'Report defaults, labels, category or draft isolation changed');
}

function payload(event, wanted, origin) {
  const [descriptionText, address, include = true] = wanted;
  const [,, w, h] = event.window;
  const parts = ['UI Bug', 'Reporter\n' + (address || 'Anonymous'), descriptionText];
  if (include) {
    parts.push('Technical context\nPondPilot ' + version + ' · Desktop · Linux\n' +
      'Window  ' + w + ' × ' + h + '\nTabs  1     Scripts  1     Tabs with errors  0\nData sources  0');
  }
  check(shows(event, reviewed) && shows(event, 'The following report will go to ' + origin + '/reports') &&
    parts.every((text) => shows(event, text)) &&
    equal(event.view.filter((v) => v.startsWith('Technical context')), include ? parts.slice(-1) : []) &&
    !event.view.some((v) => v.includes(sql) || v.includes('Original.sql')) &&
    !Object.hasOwn(event.fields, description) && !Object.hasOwn(event.fields, email),
  'The displayed review differs from the allowed synthetic report');
  return { slackPayload: { blocks: parts.map((text, i) => ({
    type: i ? 'section' : 'header', text: { type: 'plain_text', text },
  })) } };
}

function releaseList(event, index) {
  const tags = event.view.filter((v) => /^v\d+\.\d+\.\d+ {3}· {3}New {4}/.test(v));
  check(!event.view.some((v) => v.includes('v9.0.0')), 'Listed a release of the web app');
  const expected = feed.map((item) => item.tag_name + '   ·   New    ' + item.published_at.slice(0, 10));
  check(equal(tags, expected) && equal(event.selected.filter((value) => tags.includes(value)), [tags[index]]) &&
    event.view.filter((value) => /^v\d+\.\d+\.\d+ +(?:· +New +)?\d{4}-\d{2}-\d{2}$/.test(value)).length === 3 &&
    shows(event, feed[index].name) && shows(event, 'View ' + feed[index].tag_name + ' on GitHub') &&
    details.every((text, i) => shows(event, text) === (i === index)) &&
    event.state.seen_release === 'v0.0.0',
  'Wrong release order, selection, badges, date or detail pane at ' + index);
}

function checkView(event, want, origin) {
  if (want.focus) check(equal(event.focus, [want.focus]), 'Expected focus on ' + want.focus + ', got ' + event.focus);
  if (want.focus === reportButton) check(inSidebar(event.focusBox, event.window),
    'Cancel did not return focus to the report button');
  for (const field of ['selected', 'disabled', 'enabled', 'heading']) {
    for (const name of want[field] ?? []) {
      const list = event[field === 'heading' ? 'headings' : field === 'enabled' ? 'disabled' : field];
      check(shows(event, name) && list.includes(name) === (field !== 'enabled'), 'Missing ' + field + ' ' + name);
    }
  }
  for (const [name, on] of Object.entries(want.checked ?? {}))
    check(event.switches[name] === on, 'Wrong checked state for ' + name);
  for (const [name, value] of Object.entries(want.fields ?? {}))
    check(event.fields[name] === originText(value, origin), 'Wrong text in ' + name);
  for (const [name, value] of Object.entries(want.prefs ?? {}))
    check(equal(event.state.prefs[name], value), 'Preference not persisted: ' + name);
  if (want.font) {
    observed(event, 'Text size ' + want.font + ', 8 to 40 points');
    observed(event, String(want.font));
    check(event.switches['High contrast SQL colors'] === false, 'Font editing changed SQL contrast');
  }
  if (want.editorSize) check(event.state.prefs.font_size === want.editorSize, 'Wrong live editor font size');
  for (const item of want.show ?? []) observed(event, item);
  for (const item of want.hide ?? []) check(!shows(event, item), 'Unexpected ' + item);
  if (want.form || want.category) form(event, want.category ?? categories[0]);
  if (want.marker) check(event.state.seen_release === want.marker, 'Unexpected acknowledged version');
  if (want.onboarded !== undefined) check(event.state.onboarded === want.onboarded, 'Incorrect onboarding marker');
  if (want.feed !== undefined) releaseList(event, want.feed);
  if (want.size) {
    observed(event, 'Persistent');
    observed(event, 'Database size   ' + sizeLabel(event.dbBytes));
  }
  if (want.proxy) check(event.state.proxy_url === originText(want.proxy, origin), 'Wrong applied proxy URL');
}

// The explorer footer, at the bottom of the window.
function inSidebar(rect, [left, top, width, height]) {
  if (!rect) return false;
  const [x, y, w, h] = rect;
  return x >= left && w > 0 && h > 0 && x + w <= left + width / 2 && y >= top + height - 80 && y + h <= top + height;
}

// Rebuild the receiver history from explicit actions. An unexpected request
// fails even when the result screen, archive and final preferences look right.
function checkNetwork(procedure, events) {
  const origin = events[0].origin;
  const routes = procedure.routes ?? [];
  const previous = [];
  const links = [];
  let approval;
  let projection;
  let count = 0;
  let pending = false;
  for (const [i, event] of events.entries()) {
    const { command, want } = procedure.steps[i];
    const { target } = command;
    const prior = events[i - 1];
    if (urls.has(target)) links.push(urls.get(target));
    check(equal(event.links, links), 'Unexpected URL dispatch at step ' + (i + 1));
    if (want.payload) {
      projection = want.payload;
      approval = payload(event, projection, origin);
    }
    if (target === consent && approval)
      check(equal(payload(event, projection, origin), approval), 'Consent changed the reviewed report');
    if (target === 'Edit report' || target === cancel || target === reportButton) approval = undefined;
    if (procedure.report && event.view?.includes(success)) {
      const accepted = event.requests.at(-1);
      check(accepted?.method === 'POST' && accepted.response?.data?.success === true &&
        accepted.response.ns <= event.ns && !shows(event, reportTitle) && !shows(event, reviewed),
      'Report success appeared without acceptance or over a different draft');
    }
    const isSubmit = target === submit;
    const isProxy = target === testProxy && prior.fields[proxy]?.startsWith(origin);
    if (isSubmit || isProxy || target === load) {
      const request = event.requests[count];
      const headers = isSubmit ? ['accept', 'content-length', 'content-type', 'host', 'user-agent']
        : ['accept', 'host', 'user-agent'];
      check(count < routes.length && request && Number.isSafeInteger(request.ns) &&
        request.ns > prior.ns && request.ns <= event.ns &&
        request.host === new URL(origin).host && equal(request.headers, headers) &&
        request.accept === '*/*' && /^curl\/\d+(?:\.\d+)+$/.test(request.agent) &&
        request.length === Buffer.byteLength(request.body),
      'Request destination, order, metadata or timing mismatch');
      const route = routes[count];
      let data;
      if (isSubmit) {
        check(procedure.report && approval && prior.command.target === consent &&
          equal(payload(prior, projection, origin), approval) &&
          prior.switches[consent] === true && !prior.disabled.includes(submit) &&
          request.method === 'POST' && request.path === '/reports' && request.contentType === 'application/json' &&
          request.body === JSON.stringify(approval), 'Report was sent without approval of the exact payload');
        // A rejection keeps the immutable review. The next attempt still
        // needs a separate opt-in immediately before its submit action.
        if (route !== 'reject') approval = undefined;
        data = { success: route !== 'reject' };
      } else {
        const path = isProxy
          ? (count === 0 ? '/pending/health' : '/new/health')
          : '/repos/pondpilot/pondpilot/releases?per_page=50';
        check(request.method === 'GET' && request.path === path && !request.body && !request.contentType &&
          (isProxy || prior.view.some((name) => name.endsWith('Online source: ' + origin))),
        'Non-public release or proxy request');
        data = isProxy ? { status: 'ok' } : route === 'offline' ? { message: 'Offline' } : served;
      }
      previous.push({ request, data, status: route === 'offline' ? 503 : 200 });
      pending = route === 'delay';
      count++;
    } else if (command.op === 'release') {
      check(pending, 'No loopback response to release');
      pending = false;
    }
    check(event.requests.length === count, 'Unexpected network operation at step ' + (i + 1));
    for (const [j, actual] of event.requests.entries()) {
      const expected = previous[j];
      const { response, ...input } = actual;
      const { response: first, ...old } = expected.request;
      check(equal(input, old), 'Receiver input changed');
      if (pending && j === count - 1) check(response === null, 'The delayed response arrived too early');
      else {
        check(response && (first ? equal(response, first) : response.ns > prior.ns) &&
          response.ns > actual.ns && response.ns <= event.ns &&
          response.status === expected.status && equal(response.data, expected.data),
        'Missing or mismatched receiver response');
        expected.request = actual;
      }
    }
  }
  check(count === routes.length && !pending, 'Missing authorized request or late completion');
}

function checkAxisLabels(png, [x, y, w, h], light) {
  // Find the rendered axes before sampling their labels. The margin changes
  // with the font metrics and the tallest tick. Exclude tick marks themselves.
  const color = light ? 0x6f7785 : 0xa8b3c4;
  const columns = new Uint32Array(w);
  const rows = new Uint32Array(h);
  const pixel = (dx, dy) => ((y + dy) * png.width + x + dx) * 4;
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (png.data.readUIntBE(pixel(dx, dy), 3) !== color) continue;
      columns[dx]++;
      rows[dy]++;
    }
  }
  const left = columns.findIndex((n) => n > h / 2);
  const bottom = rows.findIndex((n) => n > w / 4);
  check(left > 10 && bottom > h / 2 && bottom + 15 < h, 'Missing chart axes');
  const ink = [color >> 16, (color >> 8) & 255, color & 255];
  const horizontal = new Set();
  const vertical = new Set();
  let paper = 0;
  let sampled = 0;
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (dx >= left - 7 && dy <= bottom + 6) continue;
      const at = pixel(dx, dy);
      sampled++;
      if (png.data.readUIntBE(at, 3) === (light ? 0xfdfdfd : 0x242b35)) paper++;
      // Small digits have anti-aliased edges and may have no fully opaque pixels.
      if (!ink.every((channel, i) => Math.abs(png.data[at + i] - channel) < 32)) continue;
      if (dx < left - 7) vertical.add(dy);
      if (dy > bottom + 6 && dx > left) horizontal.add(dx);
    }
  }
  function groups(points) {
    const sorted = [...points].sort((a, b) => a - b);
    return sorted.filter((p, i) => !i || p - sorted[i - 1] > 10).length;
  }
  check(groups(horizontal) === 4 && groups(vertical) >= 3 && paper > sampled * 0.9,
    'Missing contrast on chart tick labels');
}

function screenshotTheme(bytes, expected, event) {
  const { window, boxes, command } = event;
  const png = PNG.sync.read(bytes);
  const [left, top, width, height] = window;
  const light = expected === 'light';
  const palette = light ? [0xfdfdfd, 0xf2f4f8, 0x212328] : [0x242b35, 0x191d24, 0xfdfdfd];
  // A dialog dims the workspace. See scrim() in view.blood.
  const dialog = command.frame.startsWith('dialog-');
  const [veil, alpha] = light ? [0x212328, 0.35] : [0x191d24, 0.72];
  // The renderer blends in linear light.
  const linear = (c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  const encoded = (c) => 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
  const channels = (color) => [color >> 16, (color >> 8) & 255, color & 255].map(linear);
  const dimmed = palette.slice(0, 2).map((color) =>
    channels(color).map((c, i) => encoded(c * (1 - alpha) + channels(veil)[i] * alpha)));
  let covered = 0;
  const counts = [0, 0, 0];
  check(width >= 850 && height >= 550 && left >= 0 && top >= 0 &&
    left + width <= png.width && top + height <= png.height, 'Theme capture clipped the window');
  for (let y = top; y < top + height; y++) {
    for (let x = left; x < left + width; x++) {
      const p = (y * png.width + x) * 4;
      const value = (png.data[p] << 16) | (png.data[p + 1] << 8) | png.data[p + 2];
      const i = palette.indexOf(value);
      // In the dark theme the veil and the workspace background are one color.
      if (dialog && dimmed.some((rgb) => rgb.every((c, j) => Math.abs(c - png.data[p + j]) <= 2)))
        covered++;
      else if (i >= 0) counts[i]++;
    }
  }
  check(counts[0] + counts[1] + covered > width * height / 2 && counts[2] >= 40 &&
    (!dialog || (covered > width * height / 4 && counts[0] > 40_000)),
    'Rendered background and text do not match the ' + expected + ' palette');
  for (const label of command.measure) {
    const box = boxes[label];
    check(shows(event, label) && box && box[0] >= left && box[1] >= top &&
      box[0] + box[2] <= left + width && box[1] + box[3] <= top + height,
    'No visible bounds for ' + label);
    if (label.includes('chart,')) {
      checkAxisLabels(png, box, light);
      continue;
    }
    const [x, y, w, h] = box;
    // In a table card the lower rows contain column names and types.
    const card = label.startsWith('^Table ');
    const start = card ? Math.floor(h * 0.55) : 0;
    const colors = [
      palette[2], light ? 0x626c7e : 0xa8b3c4, light ? 0x4957c1 : 0xa2afff,
    ];
    let ink = 0;
    let paper = 0;
    let primary = 0;
    let muted = 0;
    for (let dy = start; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const at = ((y + dy) * png.width + x + dx) * 4;
        const pixel = png.data.readUIntBE(at, 3);
        if (colors.includes(pixel)) ink++;
        if (pixel === colors[0]) primary++;
        if (pixel === colors[1]) muted++;
        if (pixel === palette[0] || pixel === palette[1]) paper++;
      }
    }
    check(ink >= 8 && paper >= 24, 'Missing visible ' + expected + ' labels in ' + label);
    if (card) check(primary >= 25 && muted >= 8, 'Missing schema column names or data types');
  }
}

function compareFonts(events, files) {
  const preview = events.filter((e) => e.command.measure?.includes('SELECT'));
  const [initial, larger, bold, reopened, keyboard, regular, restored] = preview;
  const height = (event) => event.boxes.SELECT[3];
  const distance = (event) => event.boxes.LIMIT[1] - event.boxes.SELECT[1];
  for (const event of preview) {
    const rects = ['SELECT', 'FROM', 'LIMIT'].map((key) => event.boxes[key]);
    check(rects.every(([x, y, w, h], i) => w > 20 && h > 10 && x > event.boxes.Bold[0] &&
      (!i || y >= rects[i - 1][1] + rects[i - 1][3])) &&
      equal(event.boxes['Increase Text size'], initial.boxes['Increase Text size']) &&
      equal(event.boxes.Regular, initial.boxes.Regular) &&
      equal(event.boxes.Bold, initial.boxes.Bold), 'Font preview clipped, overlapped or moved a hit target');
  }
  check(height(initial) < height(larger) && height(bold) < height(keyboard) &&
    distance(initial) < distance(larger) && distance(larger) < distance(regular) &&
    equal(bold.boxes, reopened.boxes) && equal(regular.boxes, restored.boxes),
  'Measured preview did not follow point size across reopen');
  const live = events.filter((event) => event.command.measure?.includes(editor));
  check(live.length === 3 && equal(live[0].boxes[editor], live[1].boxes[editor]) &&
    live[2].boxes[editor][3] > live[0].boxes[editor][3] &&
    live.every((e) => e.fields[editor] === active(e.state).sql),
  'Live editor did not resize with its unmodified SQL');
  // Compare the filled glyph area at the same point size. Use only the
  // rendered token and entry rectangles, excluding the style selector.
  function coverage(event, name) {
    const png = PNG.sync.read(files.get(event.command.frame));
    const [x, y, w, h] = event.boxes[name];
    check(w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= png.width && y + h <= png.height,
      'Clipped ' + name);
    let count = 0;
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) {
        const p = (j * png.width + i) * 4;
        if (png.data[p] + png.data[p + 1] + png.data[p + 2] > 360) count++;
      }
    }
    return count;
  }
  check(coverage(bold, 'SELECT') > coverage(larger, 'SELECT') &&
    coverage(live[1], editor) > coverage(live[0], editor),
  'The heavier weight did not render in both the preview and live SQL editor');
}

function verifyZip(bytes, files) {
  const names = [];
  const entries = unzipSync(bytes, { filter: (entry) => {
    check(Object.hasOwn(files, entry.name) && entry.originalSize === Buffer.byteLength(files[entry.name]),
      'Unexpected ZIP entry or uncompressed size');
    names.push(entry.name);
    return true;
  } });
  check(names.length === 2 && Object.keys(entries).length === 2 &&
    Object.entries(files).every(([name, text]) => Buffer.from(entries[name]).equals(Buffer.from(text))),
  'ZIP lost an original filename, line ending or SQL byte');
}


const managedRows = { tables: 1, prices: 1, total: 60 };
const emptyRows = { tables: 0, prices: 0, total: null };
const filePreview = (t) => t.kind === 'file' && t.name === 'input' &&
  equal(t.headers, ['id', 'region']) && equal(t.rows, [['1', 'West'], ['2', 'East']]);
const resetPref = (state) => equal(state.prefs, defaultPrefs) &&
  !state.system_theme && !state.light && !state.proxy_url && !state.proxy_manual;
const hashesOf = (files) => Object.fromEntries(Object.entries(files).map(([name, source]) => [name, sha256(source)]));
const key = (e) => e.command.target ?? e.command.keys?.join(' ') ?? e.command.op;

function evaluate(id, events, files) {
  const procedure = procedures[id];
  const first = events[0];
  const final = events.at(-1);
  const seed = Object.entries(procedure.files).filter(([name]) => name.endsWith('.sql'));
  const privateStrings = [first.origin, feedback, revised, freshDraft, contact, 'invalid-email', 'Technical context\n',
    ...procedure.steps.filter((s) => s.command.op === 'paste').map((s) => s.command.text)];
  const inputs = hashesOf(procedure.files);
  const protection = first.protected;
  const started = first.state;
  const originalTabs = started.tabs.map(original);
  const sections = new Set();
  const outcomes = new Set();
  let cleared = '';
  let exported;
  let previous;
  let previousMode;
  let lastReport;
  let approvedProxy = '';
  let mode = 'dark';
  let changes = {};
  let schemeName = 'default';
  let originalHistory = started.tabs.map((t) => t.versions);
  let previousScript = '';
  let update;
  checkNetwork(procedure, events);
  check(resetPref(started), 'Initial preferences did not match a clean profile');
  check(equal(scriptsIn(started).map((t) => [t.name, t.sql, t.endings]),
    seed.map(([name, sql]) => [name.slice(0, -4), sql.replaceAll('\r\n', '\n'), sql.includes('\r\n') ? 'crlf' : ''])),
  'Wrong initial script names, contents, order or line endings');
  if (procedure.managed)
    check(equal(Object.keys(protection.other).sort(), ['pondpilot.db', 'workspace.json']) &&
      Object.values(protection.other).every(hash), 'Missing second workspace');
  for (const [i, event] of events.entries()) {
    const { command, want } = procedure.steps[i];
    const op = command.op;
    const target = command.target;
    const state = event.state;
    const prior = events[i - 1];
    const isWindow = op !== 'quit';
    const casePosition = 'Step ' + (i + 1) + ' (' + key(event) + ')';
    try {
      if (isWindow) {
        checkView(event, want, first.origin);
        if (want.preview) check(filePreview(active(state)), 'Missing the original two-row CSV preview');
        if (want.announce) {
          const messages = event.announcements;
          check(Array.isArray(messages) && equal(messages.map((a) => a.text), want.announce) &&
            messages.every((a) => a.source === event.source && a.ns > prior.ns && a.ns < event.ns),
          'No matching heading announcement from the active window');
          outcomes.add('Announced ' + messages.map((a) => a.text).join(' then '));
        }
        if (shows(event, notes) && shows(event, 'Got it!')) check(event.dialogs === 1, 'Missing release dialog');
        if (shows(event, reportTitle) || shows(event, reviewed))
          check(event.dialogs === 1 && !shows(event, editor), 'The report must be the only active dialog');
        if (id === '92fdc79dd2737863' && (op === 'focus' || command.keys?.[0] === 'Tab'))
          form(event, categories[0]);
        for (const name of event.headings) if (name !== 'Settings') sections.add(name);
        if (command.wait) outcomes.add(observed(event, command.wait));
        for (const name of want.show ?? []) {
          if (/description|email/i.test(name) || name.startsWith('^Sending'))
            outcomes.add(observed(event, name));
        }
        if (want.payload) lastReport = want.payload[0];
        if (want.feed !== undefined) outcomes.add(feed[want.feed].tag_name);
        if (target === 'Save proxy') approvedProxy = first.origin + '/new';
        if (target === 'Enable SQL linting') changes.lint = !prior.switches[lint];
        if (target === 'Errors only') changes.severity = 0;
        if (target === 'All') changes.severity = 2;
        if (target === 'Disable rule') changes.disabled = [...defaultPrefs.disabled, 'LINT_AL_001'];
        if (target === rule) changes.disabled = [];
        if (target === aliasRule) changes.disabled = defaultPrefs.disabled;
        if ([rule, aliasRule].includes(target)) {
          check(prior.descriptions[target] === 'Re-enable ' + target.split(' ')[0] &&
            shows(prior, '^Disabled rules'), 'Disabled rule was not labeled as a re-enable action');
        }
        if (target === 'Bold') changes.font_weight = 700;
        if (target === 'Increase Text size') changes.font_size = 15;
        if (command.keys?.[0] === 'Return' && prior.focus.includes('Increase Text size')) changes.font_size = 16;
        if (command.keys?.[0] === 'Return' && prior.focus.includes('Regular')) changes.font_weight = 400;
        if (op === 'reset') {
          cleared = target === 'Clear database' ? 'database' : 'app';
          if (cleared === 'app') changes = {};
          check(hash(event.owner) && hash(event.replacement) && event.owner !== event.replacement &&
            event.lock === true && equal(event.journals, []), 'Workspace reset did not replace its owner cleanly');
        }
        if (op === 'scheme') schemeName = command.value;
        check(event.scheme === schemeName, 'Private host theme was not applied');
        if (['Dark', 'Light', 'System'].includes(target) && want.selected?.includes(target)) mode = target.toLowerCase();
        if (want.mode) {
          screenshotTheme(files.get(command.frame), want.mode, event);
          if (op === 'scheme') {
            const shouldChange = mode === 'system';
            check(shouldChange || want.mode === mode, 'Manual mode followed the host');
            if (shouldChange) check('prefer-' + want.mode === schemeName, 'System ignored a host change');
          }
          previousMode = want.mode;
        }
        if (want.size) outcomes.add(sizeLabel(event.dbBytes));
        if (command.archive) {
          const bytes = files.get(archive);
          verifyZip(bytes, scripts);
          exported = sha256(bytes);
          check(exported === event.archive, 'ZIP changed during independent inspection');
        }
        if (command.seed) {
          check(prior.command.op === 'quit' && equal(state, { ...prior.state, seen_release: command.seed }),
            'Upgrade fixture changed more than the seen marker');
          update = command.seed;
        }
        if (update && [close, 'Got it!', 'Cancel', 'Dismiss'].includes(target) &&
            !(target === close && id === 'nav.release-offline')) update = version;
        if (want.category) outcomes.add(want.category);
      }
      if (update) check(state.seen_release === update, 'Version marker changed outside dismissal');
      if (Object.hasOwn(procedure, 'report')) {
        check(event.stored.includes('tabs') && event.stored.includes(sql) &&
          !event.stored.some((s) => privateFields.has(s) || privateStrings.some((word) => s.includes(word))),
        'Missing saved workspace or draft data entered a saved document');
      }
      if (op === 'launch' || op === 'quit') {
        check(equal(event.protected.inputs, inputs) && equal(event.protected.other, protection.other) &&
          equal(event.protected.archives, exported ? { [archive]: exported } : {}),
        'Script, local input, archive or unrelated workspace changed');
        if (procedure.managed) check(equal(event.audit, cleared ? emptyRows : managedRows),
          'Independent DuckDB reader found the wrong tables or prices');
        if (op === 'quit') {
          check(state.system_theme === (mode === 'system') &&
            (mode === 'system' || state.light === (mode === 'light')),
          'Wrong manual or System preference after exit');
        }
      }
      if (op === 'launch' || op === 'quit' || command.save) {
        check(equal(state.prefs, { ...defaultPrefs, ...changes }), 'Wrong editor preferences after save');
        check(state.proxy_url === approvedProxy && !state.proxy_manual,
          'An unapproved endpoint or connection mode persisted');
      }
      if (cleared === 'app') {
        check(!state.onboarded && resetPref(state) && state.tabs.length === 1 &&
          active(state).kind === 'guide' && !active(state).sql && !active(state).rows.length &&
          !active(state).headers.length && !active(state).versions.length &&
          !state.sources.length && !state.remotes && !state.folders && !state.closed.length,
        'Clear app data retained old preferences, scripts, previews, history or sources');
      } else {
        if (id === '499a8f240f45262c' && (op === 'quit' || command.save)) {
          check(state.tabs.length === 2 && equal(original(state.tabs[0]), originalTabs[0]) &&
            active(state).kind === 'script' && active(state).id !== originalTabs[0].id &&
            active(state).sql === '' && (!isWindow || event.fields[editor] === ''),
          'Spotlight did not create exactly one active blank editor');
        } else if (id === 'nav.theme') {
          check(equal(state.tabs.slice(0, 2).map(original), originalTabs) &&
            (!event.fields?.[editor] || event.fields[editor] === procedure.files['Series.sql']),
          'A theme switch replaced the source tab or SQL');
        } else {
          check(equal(state.tabs.map(original), originalTabs), 'Unexpected change to a tab, guide or script');
        }
        check(!state.closed.length && !state.remotes && !state.folders, 'Unexpected dormant tab or connection');
        if (op === 'quit') {
          const sourceFiles = Object.keys(procedure.files).filter((name) => name.endsWith('.csv'));
          check(equal(state.sources.map((s) => s[1]), sourceFiles), 'Unexpected file registration or missing original input');
        }
        if (id !== 'nav.theme') {
          for (const tab of state.tabs) {
            if (id === 'settings.clear-data' && filePreview(tab)) continue;
            check(!tab.rows.length && !tab.headers.length && !tab.versions.some((v) => v.kind === 'run'),
              'An unrequested query ran or produced a preview');
          }
          if (isWindow && !want.preview)
            check(!event.view.some((v) => v === 'Query running' || v.startsWith('Result grid.')),
              'An unrequested query result was visible');
          if (id === 'settings.export-queries' && key(event) === 'ctrl+s') {
            originalHistory = state.tabs.map((t) => t.versions);
            check(originalHistory.some((v) => v.length), 'No saved history before export');
          }
          if (id !== '499a8f240f45262c')
            check(equal(state.tabs.map((t) => t.versions), originalHistory), 'Saved version history changed');
        }
        if (['First', 'Second'].includes(target)) {
          check(event.fields[editor] === lintFiles[target + '.sql'], 'Lint observations came from the wrong editor');
          previousScript = target;
        }
        if (isWindow && script['Original.sql'] === seed[0]?.[1] && Object.hasOwn(event.fields, editor) &&
            id !== '499a8f240f45262c') check(event.fields[editor] === sql, 'Active editor text changed');
      }
      if (op === 'launch' && previous) {
        const saved = previous.state;
        check(state.active === saved.active && equal(state.tabs.map(original), saved.tabs.map(original)) &&
          equal(state.prefs, saved.prefs) && state.onboarded === saved.onboarded &&
          state.seen_release === (command.seed ?? saved.seen_release), 'Relaunch lost a tab, marker or preference');
      }
      if (op === 'quit') previous = event;
    } catch (error) {
      throw new Error(casePosition + ' — ' + error.message, { cause: error });
    }
  }
  if (id === 'settings.editor-font') {
    compareFonts(events, files);
    outcomes.add('Preview and SQL editor both changed size and weight with fixed button bounds');
  }
  if (id === 'nav.help') {
    check(/id: 'keyboard-shortcuts',[\s\S]{0,210}disabled: true/.test(read('src/components/spotlight/spotlight.tsx')),
      'Reconcile the web Keyboard Shortcuts flag');
    const list = events.find((e) => e.command.frame === 'shortcuts.png');
    check(shows(list, 'New Query, Ctrl Alt N') && shows(list, 'Import Queries, Ctrl I') &&
      final.links.length === 3, 'Missing usable native shortcut list or extra link dispatched');
    outcomes.add('Web Keyboard Shortcuts is disabled. Native opens the shortcut list without dispatching a command');
  }
  if (id === 'nav.theme') {
    const [series, input] = final.state.tabs;
    check(equal(final.state.tabs.map((tab) => tab.kind), ['script', 'file', 'schema', 'comparison', 'guide']) &&
      filePreview(input) && equal(series.headers, ['id', 'amount']) &&
      equal(series.rows, [['0', '0'], ['1', '2'], ['2', '4'], ['3', '6']]) &&
      series.versions.filter((v) => v.kind === 'run').length === 1,
    'Theme changes lost a tab, replaced the chart data, or re-ran the query');
    outcomes.add('Both palettes rendered chart tick labels, table columns, comparison, guide and welcome dialog');
  }
  if (id === 'nav.report-send') {
    const release = events.find((e) => e.command.op === 'release');
    check(release.requests.at(-1).response.data.success && lastReport === revised &&
      release.fields[description] === freshDraft, 'Late feedback replaced the new report');
    outcomes.add('The rejected report needed new consent and the delayed reply preserved a fresh draft');
  }
  if (id === 'settings.sql-linting') {
    check(previousScript === 'Second' && [alias, suffix].every((example) =>
      equal(example.diagnostics.map((d) => [d.code, d.severity]),
        [['LINT_AL_001', 'warning'], ['LINT_LT_012', 'info']])), 'Review pinned lint fixtures');
    outcomes.add('Both documents showed a warning and info, no problems, info alone and restored diagnostics');
  }
  const captured = events.filter((e) => e.frame).length;
  const launches = events.filter((e) => e.command.op === 'launch').length;
  const checked = [...new Set([...outcomes, ...sections])].filter((name) => name.length < 130);
  const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
  return {
    status: 'passed',
    observed: checked.join(' | ') + ' · ' + count(captured, 'frame') + ' and ' + events.length + ' recorded steps',
    effects: [
      count(launches, 'clean exit'),
      count(final.state.tabs.length, 'saved tab'),
      count(final.requests.length, 'authorized loopback request'),
      count(final.links.length, 'recorded URL action'),
      exported ? 'Independent ZIP digest ' + exported : '',
      previousMode ? 'Final rendering ' + previousMode : '',
      procedure.managed ? count(final.audit.tables, 'managed table') + ', unrelated workspace and input hashes preserved' : '',
      Object.hasOwn(procedure, 'report') ? 'No saved feedback fields' : '',
    ].filter(Boolean).join(' | '),
  };
}


// Structural mismatches invalidate a trace. A valid trace of the wrong product
// behavior is retained as failed evidence, including an interrupted gesture.
export function verifySettingsTrace(id, header, events, files, platform, binary) {
  const procedure = procedures[id];
  const origin = events[0]?.origin;
  check(procedure && header.id === id && header.platform === platform && header.installedSha256 === binary &&
    hash(binary) && events.length && ['linux-wayland', 'linux-x11'].includes(platform),
  'Wrong settings trace header or platform');
  const seen = new Set();
  const processes = new Set();
  let launched;
  let host;
  let stopped;
  function artifact(name, digest) {
    check(!seen.has(name) && hash(digest) && files.has(name) && sha256(files.get(name)) === digest,
      'Changed or missing settings artifact ' + name);
    seen.add(name);
  }
  for (const [i, event] of events.entries()) {
    const command = procedure.steps[i]?.command;
    check(command && equal(command, event.command) && Number.isSafeInteger(event.ns) &&
      event.ns > (events[i - 1]?.ns ?? 0), 'Altered or reordered settings input ' + id + ' at ' + i);
    if (event.interrupted) {
      check(i === events.length - 1 && typeof event.interrupted === 'string' &&
        ['frame.png', 'interrupted.png'].includes(event.name), 'Invalid settings interruption');
      for (const [name, digest] of Object.entries(event.partial)) {
        if (seen.has(name)) check(sha256(files.get(name)) === digest, 'Changed partial settings image');
        else {
          check(name === command.frame || (command.archive && name === archive), 'Unexpected partial artifact');
          artifact(name, digest);
        }
      }
      artifact(event.name, event.frame);
      stopped = 'Step ' + (i + 1) + ' interrupted. ' + event.interrupted;
      break;
    }
    if (command.frame) artifact(command.frame, event.frame);
    else check(!event.frame, 'Unexpected settings capture');
    if (command.archive) artifact(archive, event.archive);
    if (command.op === 'launch') {
      check(!launched && event.binary === binary && event.pid > 0 && !processes.has(event.pid) &&
        event.arch === 'x86_64' && 'linux-' + event.display === platform &&
        /^Linux /.test(event.os) && event.cpu && event.lock === true &&
        equal(event.files, i === 0 ? Object.keys(procedure.files) : []) &&
        /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) &&
        Number(origin.split(':').at(-1)) <= 65535 && event.origin === origin,
      'Wrong installed process, host, inputs, lock or receiver');
      launched = event;
      processes.add(event.pid);
    } else check(launched, 'Settings action without an installed process');
    check(event.state && Array.isArray(event.state.tabs) && active(event.state) &&
      Array.isArray(event.requests) && Array.isArray(event.links) && typeof event.scheme === 'string',
    'Missing settings observations');
    if (command.op === 'quit') {
      check(event.pid === launched.pid && event.exit === 0 && event.lock === false &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) && hash(event.workspace) && hash(event.database),
      'Dirty settings shutdown, missing managed file or unexpected driver');
      const actual = installedHost(launched, event, platform);
      host ??= actual;
      check(equal(host, actual), 'Changed installed settings host across launches');
      launched = undefined;
    } else {
      check(Array.isArray(event.view) && event.view.length && Array.isArray(event.focus) &&
        Array.isArray(event.selected) && Array.isArray(event.disabled) && Array.isArray(event.headings) &&
        event.fields && event.switches && event.boxes && event.window?.length === 4 &&
        event.window.every(Number.isInteger), 'Missing live settings view');
      if (command.target)
        check(typeof event.target === 'string' && matches(command.target, event.target) &&
          priorTarget(events[i - 1], command), 'Missing or wrong settings target ' + command.target);
      if (command.op === 'point') {
        const [x, y, w, h] = event.rect;
        check(w > 0 && h > 0 && equal(event.point, [x + Math.floor(w / 2), y + Math.floor(h / 2)]),
          'Pointer missed its settings target');
        if (command.target === reportButton)
          check(inSidebar(event.rect, events[i - 1].window), 'Wrong report opener');
      }
      if (command.op === 'paste') {
        const input = originText(command.text, origin);
        check(command.field === 'Destination'
          ? event.pasted?.endsWith('/' + id + '/queries.zip') && event.pasted === event.fields.Destination
          : input === event.pasted && event.fields[command.field] === input,
        'Settings field did not receive the recorded text');
      }
      if (command.wait) check(shows(event, command.wait), 'Missing settled control ' + command.wait);
    }
  }
  sameSet(seen, new Set(files.keys()), 'Installed settings artifacts ' + id);
  check(seen.has('frame.png'), 'Missing installed settings frame');
  if (stopped) return { host, result: { status: 'failed', reason: stopped } };
  check(!launched && host && events.length === procedure.steps.length, 'Incomplete settings lifetime ' + id);
  try {
    return { host, result: evaluate(id, events, files) };
  } catch (error) {
    if (error.constructor !== Error) throw error;
    return { host, result: { status: 'failed', reason: id + ' failed. ' + error.message } };
  }
}

function priorTarget(event, command) {
  return event && event.view && shows(event, command.target);
}

export function settingsResults(dir, platform, binary, ids = settingsIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed settings case folders');
  let host;
  const cases = ids.map((id) => {
    const path = join(folder, id);
    const [header, ...events] = file(path, 'input.log').toString('utf8').trimEnd().split('\n')
      .map((line) => JSON.parse(line));
    const files = new Map(readdirSync(path).filter((name) => name !== 'input.log')
      .map((name) => [name, file(path, name)]));
    const actual = verifySettingsTrace(id, header, events, files, platform, binary);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Mixed installed settings hosts on ' + platform);
    }
    return actual.result;
  });
  check(host, 'No complete installed settings process on ' + platform);
  return { host, cases };
}
