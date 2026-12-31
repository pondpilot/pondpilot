// Public sql script controller API's
// By convetion the order should follow CRUD groups!

import { showAlert } from '@components/app-notifications';
import { createScriptVersionController } from '@controllers/script-version';
import { persistDeleteTab } from '@controllers/tab/persist';
import { deleteTabImpl } from '@controllers/tab/pure';
import { SQL_SCRIPT_TABLE_NAME } from '@models/persisted-store';
import { ScriptLanguage, SQLScript, SQLScriptId } from '@models/sql-script';
import { TabId } from '@models/tab';
import { getCurrentDuckDBConnectionPool } from '@services/duckdb-pool/current-pool';
import { useAppStore } from '@store/app-store';
import { findUniqueName, getAllExistingNames } from '@utils/helpers';
import { createPersistenceCatchHandler } from '@utils/persistence-logger';
import { ensureScript, makeSQLScriptId } from '@utils/sql-script';

import { persistDeleteSqlScript } from './persist';
import { deleteSqlScriptImpl } from './pure';

/**
 * ------------------------------------------------------------
 * -------------------------- Create --------------------------
 * ------------------------------------------------------------
 */

export const createSQLScript = (
  name: string = 'query',
  content: string = '',
  language: ScriptLanguage = 'sql',
  isForeign = false,
): SQLScript => {
  const { sqlScripts, comparisons } = useAppStore.getState();

  // Generate unique name checking both SQL scripts and comparisons
  const allExistingNames = getAllExistingNames({ comparisons, sqlScripts });

  const fileName = findUniqueName(name, (value) => allExistingNames.has(value));
  const sqlScriptId = makeSQLScriptId();
  const sqlScript: SQLScript = {
    id: sqlScriptId,
    name: fileName,
    content,
    ...(language !== 'sql' && { language }),
    ...(isForeign && { isForeign }),
  };

  // Add the new SQL script to the store
  useAppStore.setState(
    (state) => ({
      sqlScripts: new Map(state.sqlScripts).set(sqlScriptId, sqlScript),
    }),
    undefined,
    'AppStore/createSQLScript',
  );

  // Persist the new SQL script to IndexedDB
  const iDb = useAppStore.getState()._iDbConn;
  if (iDb) {
    iDb
      .put(SQL_SCRIPT_TABLE_NAME, sqlScript, sqlScriptId)
      .catch(createPersistenceCatchHandler('persist new SQL script'));
  }

  return sqlScript;
};

/**
 * ------------------------------------------------------------
 * -------------------------- Read ---------------------------
 * ------------------------------------------------------------
 */

/**
 * ------------------------------------------------------------
 * -------------------------- Update --------------------------
 * ------------------------------------------------------------
 */

const updateSQLScript = (id: SQLScriptId, changes: Partial<SQLScript>, action: string): void => {
  const { sqlScripts, _iDbConn: iDb } = useAppStore.getState();
  const updatedScript: SQLScript = { ...ensureScript(id, sqlScripts), ...changes };

  useAppStore.setState(
    { sqlScripts: new Map(sqlScripts).set(id, updatedScript) },
    undefined,
    `AppStore/${action}`,
  );

  iDb
    ?.put(SQL_SCRIPT_TABLE_NAME, updatedScript, id)
    .catch(createPersistenceCatchHandler('persist SQL script update'));
};

export const updateSQLScriptContent = (
  sqlScriptOrId: SQLScript | SQLScriptId,
  newContent: string,
): void => {
  // Editors can hold an older version of the script, so only its ID counts.
  const id = typeof sqlScriptOrId === 'string' ? sqlScriptOrId : sqlScriptOrId.id;
  updateSQLScript(id, { content: newContent }, 'updateSQLScriptContent');
};

/** The user has decided to run a script that somebody else may have written. */
export const trustSQLScript = (id: SQLScriptId): void => {
  if (useAppStore.getState().sqlScripts.get(id)?.isForeign) {
    updateSQLScript(id, { isForeign: false }, 'trustSQLScript');
  }
};

export const renameSQLScript = (sqlScriptOrId: SQLScript | SQLScriptId, newName: string): void => {
  const { sqlScripts, comparisons } = useAppStore.getState();

  // Check if the script exists
  const sqlScript = ensureScript(sqlScriptOrId, sqlScripts);

  // Make sure the name is unique among other scripts and comparisons
  const allExistingNames = getAllExistingNames({
    comparisons,
    sqlScripts,
    excludeId: sqlScript.id,
  });

  const uniqueName = findUniqueName(newName, (value) => allExistingNames.has(value));

  // Create updated script
  const updatedScript: SQLScript = {
    ...sqlScript,
    name: uniqueName,
  };

  // Update the store
  const newSqlScripts = new Map(sqlScripts);
  newSqlScripts.set(sqlScript.id, updatedScript);

  // Update the store with changes
  useAppStore.setState(
    {
      sqlScripts: newSqlScripts,
    },
    undefined,
    'AppStore/renameSQLScript',
  );

  // Persist the changes to IndexedDB
  const iDb = useAppStore.getState()._iDbConn;
  if (iDb) {
    iDb
      .put(SQL_SCRIPT_TABLE_NAME, updatedScript, sqlScript.id)
      .catch(createPersistenceCatchHandler('persist SQL script rename'));
  }
};

/**
 * ------------------------------------------------------------
 * -------------------------- Delete --------------------------
 * ------------------------------------------------------------
 */

/**
 * Deletes one or more SQL scripts from the store and persists the change.
 * This also deletes any tabs that are associated with the SQL scripts being deleted.
 *
 * @param sqlScriptIds - iterable of IDs of SQL scripts to delete
 */
export const deleteSqlScripts = async (sqlScriptIds: Iterable<SQLScriptId>) => {
  const {
    sqlScripts,
    scriptAccessTimes,
    sqlScriptSessions,
    tabs,
    tabOrder,
    activeTabId,
    previewTabId,
    _iDbConn: iDbConn,
  } = useAppStore.getState();

  // Convert to array once to safely iterate multiple times (iterables like generators
  // are consumed after first iteration)
  const scriptIdArray = Array.from(sqlScriptIds);
  const sqlScriptIdsToDeleteSet = new Set(scriptIdArray);

  const newSqlScripts = deleteSqlScriptImpl(scriptIdArray, sqlScripts);

  const tabsToDelete: TabId[] = [];

  for (const [tabId, tab] of tabs.entries()) {
    if (tab.type === 'script') {
      if (sqlScriptIdsToDeleteSet.has(tab.sqlScriptId)) {
        tabsToDelete.push(tabId);
      }
    }
  }

  let newTabs = tabs;
  let newTabOrder = tabOrder;
  let newActiveTabId = activeTabId;
  let newPreviewTabId = previewTabId;

  if (tabsToDelete.length > 0) {
    const pool = getCurrentDuckDBConnectionPool();
    if (pool) {
      // allSettled, not all: one unpin rejecting (e.g. a slot raced by a
      // concurrent eviction) must not abandon the sibling unpins and leak
      // their pinned connection slots.
      const unpinResults = await Promise.allSettled(
        tabsToDelete.map((tabId) => pool.unpinTab(tabId)),
      );
      for (const result of unpinResults) {
        if (result.status === 'rejected') {
          console.error(
            'Failed to unpin tab connection during SQL script deletion:',
            result.reason,
          );
        }
      }
    }

    const result = deleteTabImpl({
      deleteTabIds: tabsToDelete,
      tabs,
      tabOrder,
      activeTabId,
      previewTabId,
    });

    newTabs = result.newTabs;
    newTabOrder = result.newTabOrder;
    newActiveTabId = result.newActiveTabId;
    newPreviewTabId = result.newPreviewTabId;
  }

  const newScriptAccessTimes = new Map(
    Array.from(scriptAccessTimes).filter(([id]) => !sqlScriptIdsToDeleteSet.has(id)),
  );
  const newSqlScriptSessions = new Map(
    Array.from(sqlScriptSessions).filter(([id]) => !sqlScriptIdsToDeleteSet.has(id)),
  );

  useAppStore.setState(
    {
      sqlScripts: newSqlScripts,
      scriptAccessTimes: newScriptAccessTimes,
      sqlScriptSessions: newSqlScriptSessions,
      tabs: newTabs,
      tabOrder: newTabOrder,
      activeTabId: newActiveTabId,
      previewTabId: newPreviewTabId,
    },
    undefined,
    'AppStore/deleteSqlScript',
  );

  if (iDbConn) {
    // Delete SQL scripts from IndexedDB
    persistDeleteSqlScript(iDbConn, scriptIdArray);

    // Delete associated tabs from IndexedDB if any
    if (tabsToDelete.length) {
      persistDeleteTab(iDbConn, tabsToDelete, newActiveTabId, newPreviewTabId, newTabOrder);
    }

    // Delete all versions for the deleted scripts.
    // Use Promise.allSettled to ensure all deletions are attempted even if some fail.
    const versionController = createScriptVersionController(iDbConn);

    const results = await Promise.allSettled(
      scriptIdArray.map((scriptId) => versionController.deleteVersionsForScript(scriptId)),
    );

    // Collect failures with their error details
    const failures = results
      .map((result, index) => ({ result, scriptId: scriptIdArray[index] }))
      .filter(
        (item): item is { result: PromiseRejectedResult; scriptId: SQLScriptId } =>
          item.result.status === 'rejected',
      );

    // Log detailed errors and show aggregated warning to user
    if (failures.length > 0) {
      failures.forEach(({ scriptId, result }) => {
        console.error(`Failed to delete versions for script ${scriptId}:`, result.reason);
      });

      showAlert({
        title: 'Warning',
        message: `Failed to delete version history for ${failures.length} script${failures.length > 1 ? 's' : ''}. The scripts have been deleted but some version history may remain.`,
        color: 'yellow',
      });
    }
  }
};
