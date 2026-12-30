// One registry drives discovery, installed launches and independent replay.
// Only input commands and trace headers cross into the test desktop.
import { accessIds, accessInputs, accessResults } from './access-installed.mjs';
import { bindingsIds, bindingsInputs, bindingsResults } from './bindings-installed.mjs';
import { chartIds, chartInputs, chartResults } from './chart-installed.mjs';
import { clipboardIds, clipboardInputs, clipboardResults } from './clipboard-installed.mjs';
import { compareIds, compareInputs, compareResults } from './compare-installed.mjs';
import { navigationIds, navigationInputs, navigationResults } from './navigation-installed.mjs';
import { schemaIds, schemaInputs, schemaResults } from './schema-installed.mjs';
import { settingsIds, settingsInputs, settingsResults } from './settings-installed.mjs';
import { editorIds, editorInputs, editorResults } from './editor-installed.mjs';
import { formatIds, formatResults } from './formats.mjs';
import { gridIds, gridInputs, gridResults, recordGridReferences } from './grid.mjs';
import { ledgerIds, ledgerResults } from './installed.mjs';
import { libraryIds, libraryInputs, libraryResults } from './library-installed.mjs';
import { readersIds, readersInputs, readersResults } from './readers-installed.mjs';
import { remoteIds, remoteInputs, remoteResults } from './remote-installed.mjs';
import { recordSessionReferences, sessionIds, sessionInputs, sessionResults } from './session-installed.mjs';
import { sourceIds, sourceResults } from './sources.mjs';
import { sqlInputs, sqlProcedures } from './sql-plan.mjs';
import { sqlResults } from './sql.mjs';
import { workspaceIds, workspaceInputs, workspaceResults } from './workspace-installed.mjs';

export const sqlPlans = sqlProcedures();

function workflow(key, ids, results, options = {}) {
  return {
    key,
    ids,
    results,
    recipe: 'test-installed',
    source: 'native/tests/coverage/installed_' + key + '.py',
    ...options,
  };
}

export const installedSuites = {
  'installed-linux': workflow('installed', ledgerIds, ledgerResults, {
    source: 'native/tests/installed.py',
    traceKeys: ['import', 'restart', 'interruption', 'crash'],
  }),
  'installed-sql': workflow('sql', Object.keys(sqlPlans), sqlResults, {
    batch: 12,
    inputs: (ids) => sqlInputs(Object.fromEntries(ids.map((id) => [id, sqlPlans[id]]))),
  }),
  'installed-formats': workflow('formats', formatIds, formatResults, {
    recipe: 'test-formats',
    source: 'native/tests/installed_formats.py',
  }),
  'installed-grid': workflow('grid', gridIds, gridResults, {
    batch: 8,
    inputs: gridInputs,
    references: recordGridReferences,
  }),
  'installed-sources': workflow('sources', sourceIds, sourceResults, { batch: 12 }),
  'installed-readers': workflow('readers', readersIds, readersResults, { inputs: readersInputs }),
  'installed-session': workflow('session', sessionIds, sessionResults, {
    inputs: sessionInputs,
    references: recordSessionReferences,
  }),
  'installed-library': workflow('library', libraryIds, libraryResults, {
    inputs: libraryInputs,
    batch: 8,
  }),
  'installed-workspace': workflow('workspace', workspaceIds, workspaceResults, {
    inputs: workspaceInputs,
    batch: 8,
  }),
  'installed-access': workflow('access', accessIds, accessResults, { inputs: accessInputs }),
  'installed-remote': workflow('remote', remoteIds, remoteResults, {
    inputs: remoteInputs,
    batch: 8,
  }),
  'installed-editor': workflow('editor', editorIds, editorResults, {
    inputs: editorInputs,
    batch: 10,
  }),
  'installed-bindings': workflow('bindings', bindingsIds, bindingsResults, {
    inputs: bindingsInputs,
    batch: 16,
  }),
  'installed-chart': workflow('chart', chartIds, chartResults, {
    inputs: chartInputs,
    batch: 10,
  }),
  'installed-clipboard': workflow('clipboard', clipboardIds, clipboardResults, {
    inputs: clipboardInputs,
    batch: 10,
  }),
  'installed-navigation': workflow('navigation', navigationIds, navigationResults, {
    inputs: navigationInputs,
    batch: 10,
  }),
  'installed-schema': workflow('schema', schemaIds, schemaResults, {
    inputs: schemaInputs,
    batch: 10,
  }),
  'installed-compare': workflow('compare', compareIds, compareResults, {
    inputs: compareInputs,
    batch: 8,
  }),
  'installed-settings': workflow('settings', settingsIds, settingsResults, {
    inputs: settingsInputs,
    batch: 10,
  }),
};
