import { IconType } from '@components/named-icon';
import { deleteComparisonImpl } from '@controllers/comparison/pure';
import { persistPutSqlScriptSession } from '@controllers/sql-script/persist';
import { deleteTabImpl } from '@controllers/tab/pure';
import { PROGRESS_CLEANUP_MAX_AGE_MS } from '@features/comparison/config/execution-config';
import {
  Comparison,
  ComparisonConfig,
  ComparisonExecutionProgress,
  ComparisonId,
  SchemaComparisonResult,
} from '@models/comparison';
import { ContentViewState } from '@models/content-view';
import {
  AnyDataSource,
  AnyFlatFileDataSource,
  DuckLakeCatalog,
  IcebergCatalog,
  LocalDB,
  MotherDuckConnection,
  QuackConnection,
  RemoteDB,
  PersistentDataSourceId,
} from '@models/data-source';
import { DataBaseModel, DBFunctionsMetadata, DBTableOrViewSchema } from '@models/db';
import { PERSISTENT_DB_NAME } from '@models/db-persistence';
import { ExportFormat } from '@models/export-options';
import { LocalEntry, LocalEntryId, LocalFile } from '@models/file-system';
import { AppIdbSchema } from '@models/persisted-store';
import { ScriptLanguage, SQLScript, SQLScriptId, SQLScriptSession } from '@models/sql-script';
import { AnyTab, ComparisonTab, ScriptTab, TabId, TabReactiveState, TabType } from '@models/tab';
import { getDatabaseIdentifier, isFlatFileDataSource } from '@utils/data-source';
import { getTabIcon, getTabName } from '@utils/navigation';
import { getScriptLanguage } from '@utils/script-language';
import { IDBPDatabase } from 'idb';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { useShallow } from 'zustand/react/shallow';

import { resetAppData } from './restore';
import { createSelectors } from './utils';
import { SpotlightView } from '../components/spotlight/model';
import type { TabExecutionError } from '../controllers/tab/tab-controller';
import type { SourceSelectionCallback } from '../features/comparison/hooks/use-comparison-source-selection';

type AppLoadState = 'init' | 'core-ready' | 'ready' | 'error';

type AppStore = {
  /**
   * Connection to the IndexedDB database. May be null if we had an error
   * while opening the database.
   *
   * This is a private property and should not be accessed directly.
   *
   * Used to persist the app state when connection is available.
   */
  _iDbConn: IDBPDatabase<AppIdbSchema> | null;

  /**
   * The current state of the app. Core-ready means persisted scripts are available,
   * while DuckDB-backed features are still initializing.
   */
  appLoadState: AppLoadState;

  /** The tab that was active when the app started. Nobody opened it in this session. */
  restoredTabId: TabId | null;

  /**
   * A mapping of persistent data source ids to their corresponding objects.
   */
  dataSources: Map<PersistentDataSourceId, AnyDataSource>;

  /**
   * A mapping of local entry identifiers to their corresponding LocalEntry objects.
   */
  localEntries: Map<LocalEntryId, LocalEntry>;

  /**
   * A mapping of data source local file identifiers to their registered File objects.
   */
  registeredFiles: Map<LocalEntryId, File>;

  /**
   * A mapping of SQL script identifiers to their corresponding SQLScript objects.
   */
  sqlScripts: Map<SQLScriptId, SQLScript>;

  /**
   * Per-script DuckDB session state restored before each run.
   */
  sqlScriptSessions: Map<SQLScriptId, SQLScriptSession>;

  /**
   * A mapping of comparison identifiers to their corresponding Comparison objects.
   */
  comparisons: Map<ComparisonId, Comparison>;

  /**
   * A mapping of tab identifiers to their corresponding Tab objects.
   */
  tabs: Map<TabId, AnyTab>;

  /**
   * A mapping of database names to their corresponding
   * DataBaseModel objects with metadata.
   *
   * This is not persisted in the IndexedDB and instead recreated on app load and
   * then kept in sync with the database.
   */
  databaseMetadata: Map<string, DataBaseModel>;

  /**
   * A list of DuckDB function metadata.
   * This is not persisted in IndexedDB and is recreated on app load.
   *
   * Stored in app state to support potential future use cases,
   * such as dynamically updating tooltips after executing DDL SQL
   * that creates custom functions. While this may appear to be
   * over-engineering at the moment, it avoids future refactoring
   * and improves maintainability by anticipating those needs.
   */
  duckDBFunctions: DBFunctionsMetadata[];

  /**
   * A mapping of tab identifiers to their execution errors.
   * This is not persisted in IndexedDB as errors are temporary
   * and should be cleared on app reload.
   */
  tabExecutionErrors: Map<TabId, TabExecutionError>;

  /**
   * A mapping of data source identifiers to their last access times.
   */
  dataSourceAccessTimes: Map<PersistentDataSourceId, number>;

  /**
   * A mapping of SQL script identifiers to their last access times.
   */
  scriptAccessTimes: Map<SQLScriptId, number>;

  /**
   * A mapping of database table/view identifiers to their last access times.
   */
  tableAccessTimes: Map<string, number>;

  /**
   * Callback function for comparison source selection.
   * When this is set, spotlight will use it to handle data source selections
   * instead of opening tabs. This allows the comparison feature to capture
   * source selections.
   *
   * This is not persisted as it's only active during comparison configuration.
   */
  comparisonSourceSelectionCallback: SourceSelectionCallback | null;

  /**
   * The current view for the spotlight. Allows features like comparison source
   * selection to request a specific view before opening spotlight.
   */
  spotlightView: SpotlightView;

  /**
   * Runtime execution progress for comparison jobs (not persisted).
   */
  comparisonExecutionProgress: Map<ComparisonId, ComparisonExecutionProgress>;

  /**
   * When set, the iceberg reconnect modal will be shown for this catalog.
   * Not persisted — purely transient UI state.
   */
  icebergReconnectCatalogId: PersistentDataSourceId | null;

  /**
   * When set, the MotherDuck reconnect modal will be shown for this connection.
   * Not persisted — purely transient UI state.
   */
  motherduckReconnectConnectionId: PersistentDataSourceId | null;

  /**
   * Pending "Convert To" action from the data explorer context menu.
   * When set, the data view info pane will open the export modal
   * with the specified format pre-selected once the tab's data adapter is ready.
   */
  pendingConvert: { tabId: TabId; format: ExportFormat } | null;
} & ContentViewState;

const initialState: AppStore = {
  _iDbConn: null,
  appLoadState: 'init',
  restoredTabId: null,
  dataSources: new Map(),
  localEntries: new Map(),
  registeredFiles: new Map(),
  sqlScripts: new Map(),
  sqlScriptSessions: new Map(),
  comparisons: new Map(),
  tabs: new Map(),
  databaseMetadata: new Map(),
  duckDBFunctions: [],
  tabExecutionErrors: new Map(),
  dataSourceAccessTimes: new Map(),
  scriptAccessTimes: new Map(),
  tableAccessTimes: new Map(),
  comparisonSourceSelectionCallback: null,
  spotlightView: 'home',
  comparisonExecutionProgress: new Map(),
  icebergReconnectCatalogId: null,
  motherduckReconnectConnectionId: null,
  pendingConvert: null,
  // From ContentViewState
  activeTabId: null,
  previewTabId: null,
  tabOrder: [],
};

export const useAppStore =
  // Wrapper that creates simple getters, so you can just call
  // `useInitStore.use.someStateAttr()` instead of `useInitStore((state) => state.someStateAttr)`
  createSelectors(
    create<AppStore>()(
      // Adds redux devtools support - use in Chrome!
      devtools(() => initialState, { name: 'AppStore' }),
    ),
  );

// Common selectors
export function useSqlScriptIdForActiveTab(): SQLScriptId | null {
  return useAppStore((state) => {
    if (!state.activeTabId) return null;

    const tab = state.tabs.get(state.activeTabId);
    if (!tab) return null;
    if (tab.type !== 'script') {
      console.warn(`Attempted to get SQLScriptId for non-script tab: ${tab.id}`);
      return null;
    }

    return tab.sqlScriptId;
  });
}

export function useIsSqlScriptIdOnActiveTab(id: SQLScriptId | null): boolean {
  return useAppStore((state) => {
    if (!id) return false;
    if (!state.activeTabId) return false;

    const tab = state.tabs.get(state.activeTabId);
    if (!tab) return false;
    if (tab.type !== 'script') {
      return false;
    }

    return tab.sqlScriptId === id;
  });
}

export function useIsActiveTabId(tabId: TabId | null): boolean {
  return useAppStore((state) => {
    if (!tabId) return false;
    return state.activeTabId === tabId;
  });
}

export function useIsLocalDBElementOnActiveTab(
  id: PersistentDataSourceId | null | undefined,
  schemaName: string | null | undefined,
  objectName: string | null | undefined,
  columnName: string | null | undefined,
): boolean {
  return useAppStore((state) => {
    // If we do not have db source id, schema & object OR we have a column
    // means this can't be displayed in the tab. Only tables/views aka objects
    // can be displayed in the tab.
    if (!id || !schemaName || !objectName || columnName) return false;
    if (!state.activeTabId) return false;

    const tab = state.tabs.get(state.activeTabId);
    if (!tab) return false;
    if (tab.type !== 'data-source' || tab.dataSourceType !== 'db') {
      return false;
    }

    return (
      tab.dataSourceId === id && tab.schemaName === schemaName && tab.objectName === objectName
    );
  });
}

type ProgressUpdater = (
  previous: ComparisonExecutionProgress | undefined,
) => ComparisonExecutionProgress | null;

export const updateComparisonExecutionProgress = (
  comparisonId: ComparisonId,
  updater: ProgressUpdater,
  action: string = 'AppStore/updateComparisonExecutionProgress',
): void => {
  useAppStore.setState(
    (state) => {
      const map = new Map(state.comparisonExecutionProgress);
      const previous = map.get(comparisonId);
      const next = updater(previous);
      if (next === null) {
        map.delete(comparisonId);
      } else {
        map.set(comparisonId, next);
      }
      return { comparisonExecutionProgress: map };
    },
    undefined,
    action,
  );
};

export const clearComparisonExecutionProgress = (comparisonId: ComparisonId): void => {
  updateComparisonExecutionProgress(
    comparisonId,
    () => null,
    'AppStore/clearComparisonExecutionProgress',
  );
};

export const markComparisonCancelRequested = (comparisonId: ComparisonId): void => {
  updateComparisonExecutionProgress(
    comparisonId,
    (prev) => {
      if (!prev) {
        const now = Date.now();
        return {
          stage: 'cancelled',
          startedAt: now,
          updatedAt: now,
          completedBuckets: 0,
          pendingBuckets: 0,
          totalBuckets: 0,
          processedRows: 0,
          diffRows: 0,
          currentBucket: null,
          cancelRequested: true,
          supportsFinishEarly: false,
        };
      }
      return { ...prev, cancelRequested: true, updatedAt: Date.now() };
    },
    'AppStore/markComparisonCancelRequested',
  );
};

/**
 * Cleans up stale comparison execution progress entries that haven't been updated recently.
 * This prevents memory leaks from orphaned progress entries.
 * Uses PROGRESS_CLEANUP_MAX_AGE_MS from execution config (default: 5 minutes)
 */
export const cleanupStaleComparisonProgress = (maxAgeMs?: number): void => {
  const maxAge = maxAgeMs ?? PROGRESS_CLEANUP_MAX_AGE_MS;
  useAppStore.setState(
    (state) => {
      const now = Date.now();
      const map = new Map(state.comparisonExecutionProgress);
      let removedCount = 0;

      for (const [comparisonId, progress] of map.entries()) {
        const age = now - progress.updatedAt;
        if (age > maxAge) {
          map.delete(comparisonId);
          removedCount += 1;
        }
      }

      if (removedCount > 0) {
        return { comparisonExecutionProgress: map };
      }

      return state;
    },
    undefined,
    'AppStore/cleanupStaleComparisonProgress',
  );
};

export function useComparisonExecutionProgress(
  comparisonId: ComparisonId | null,
): ComparisonExecutionProgress | null {
  return useAppStore((state) => {
    if (!comparisonId) {
      return null;
    }
    return state.comparisonExecutionProgress.get(comparisonId) ?? null;
  });
}

/**
 * Returns the schema of the object in the database from
 * state metadata. This is only available for attached
 * databases and file data sources.
 */
export function useDataSourceObjectSchema(
  dataSource: AnyDataSource,
  schemaName?: string,
  objectName?: string,
): DBTableOrViewSchema {
  return useAppStore(
    useShallow((state) => {
      let dbName: string;

      if (isFlatFileDataSource(dataSource)) {
        dbName = PERSISTENT_DB_NAME;
        schemaName = 'main';
        objectName = dataSource.viewName;
      } else {
        dbName = getDatabaseIdentifier(dataSource);

        if (!schemaName || !objectName) {
          console.error(
            'Schema name and object name were missing when trying to read schema of database object',
          );
          return [];
        }
      }
      return (
        state.databaseMetadata
          .get(dbName)
          ?.schemas?.find((schema) => schema.name === schemaName)
          ?.objects?.find((object) => object.name === objectName)?.columns || []
      );
    }),
  );
}

export function useDataSourceIdForActiveTab(): PersistentDataSourceId | null {
  return useAppStore((state) => {
    if (!state.activeTabId) return null;

    const tab = state.tabs.get(state.activeTabId);
    if (!tab) return null;
    if (tab.type !== 'data-source' || tab.dataSourceType !== 'file') {
      return null;
    }

    return tab.dataSourceId;
  });
}

// Memoized selectors

// We use separate memoized selectors for each necessary field, to avoid
// using complex comparator functions...

export function useProtectedViews(): Set<string> {
  return useAppStore(
    useShallow(
      (state) =>
        new Set([
          ...Array.from(state.dataSources.values())
            .filter(
              (dataSource) =>
                dataSource.type !== 'attached-db' &&
                dataSource.type !== 'remote-db' &&
                dataSource.type !== 'iceberg-catalog' &&
                dataSource.type !== 'ducklake-catalog' &&
                dataSource.type !== 'quack' &&
                dataSource.type !== 'motherduck',
            )
            .map((dataSource): string => (dataSource as AnyFlatFileDataSource).viewName),
          ...Array.from(state.comparisons.values())
            .map((comparison) => comparison.resultsTableName)
            .filter((name): name is string => Boolean(name)),
        ]),
    ),
  );
}

export function useFlatFileDataSourceEMap(): Map<PersistentDataSourceId, AnyFlatFileDataSource> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.dataSources.entries())
            // Unfortunately, typescript doesn't infer from filter here, hence explicit cast
            .filter(
              ([, dataSource]) =>
                dataSource.type !== 'attached-db' &&
                dataSource.type !== 'remote-db' &&
                dataSource.type !== 'iceberg-catalog' &&
                dataSource.type !== 'ducklake-catalog' &&
                dataSource.type !== 'quack' &&
                dataSource.type !== 'motherduck',
            ) as [PersistentDataSourceId, AnyFlatFileDataSource][],
        ),
    ),
  );
}

export function useFlatFileDataSourceMap(): Map<PersistentDataSourceId, AnyFlatFileDataSource> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.dataSources.entries())
            // Unfortunately, typescript doesn't infer from filter here, hence explicit cast
            .filter(
              ([, dataSource]) =>
                dataSource.type !== 'attached-db' &&
                dataSource.type !== 'remote-db' &&
                dataSource.type !== 'iceberg-catalog' &&
                dataSource.type !== 'ducklake-catalog' &&
                dataSource.type !== 'quack' &&
                dataSource.type !== 'motherduck',
            ) as [PersistentDataSourceId, AnyFlatFileDataSource][],
        ),
    ),
  );
}

export function useLocalDBDataSourceMap(): Map<PersistentDataSourceId, LocalDB> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.dataSources.entries())
            // Unfortunately, typescript doesn't infer from filter here, hence explicit cast
            .filter(([, dataSource]) => dataSource.type === 'attached-db') as [
            PersistentDataSourceId,
            LocalDB,
          ][],
        ),
    ),
  );
}

export function useDatabaseDataSourceMap(): Map<
  PersistentDataSourceId,
  LocalDB | RemoteDB | IcebergCatalog | DuckLakeCatalog | QuackConnection | MotherDuckConnection
> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.dataSources.entries())
            // Include local, remote, iceberg, ducklake catalog, Quack, and MotherDuck databases
            .filter(
              ([, dataSource]) =>
                dataSource.type === 'attached-db' ||
                dataSource.type === 'remote-db' ||
                dataSource.type === 'iceberg-catalog' ||
                dataSource.type === 'ducklake-catalog' ||
                dataSource.type === 'quack' ||
                dataSource.type === 'motherduck',
            ) as [
            PersistentDataSourceId,
            (
              | LocalDB
              | RemoteDB
              | IcebergCatalog
              | DuckLakeCatalog
              | QuackConnection
              | MotherDuckConnection
            ),
          ][],
        ),
    ),
  );
}

export function useLocalDBMetadata(): Map<string, DataBaseModel> {
  return useAppStore(useShallow((state) => state.databaseMetadata));
}

/**
 * A React hook to access the list of DuckDB functions from app state.
 *
 * The function metadata is kept in global state to enable potential future
 * updates—e.g., updating tooltips dynamically after executing DDL SQL that
 * defines custom functions. Using a centralized hook ensures consistency
 * and flexibility as the feature evolves.
 *
 * @returns The current list of DuckDB functions
 */
export function useDuckDBFunctions(): DBFunctionsMetadata[] {
  return useAppStore(useShallow((state) => state.duckDBFunctions));
}

export function useLocalDBLocalEntriesMap(): Map<LocalEntryId, LocalFile> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.dataSources.values())
            // Unfortunately, typescript doesn't infer from filter here, hence explicit cast
            .filter((dataSource) => dataSource.type === 'attached-db')
            .map((localDB) => state.localEntries.get(localDB.fileSourceId))
            // This filter should be unnecessary as this should always be true,
            // unless our state is inconsistent state. But for safety we check it.
            .filter((entry): entry is LocalFile => !!entry && entry.kind === 'file')
            .map((entry) => [entry.id, entry]),
        ),
    ),
  );
}

export function useScriptLanguageMap(): Map<SQLScriptId, ScriptLanguage> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.sqlScripts).map(([id, script]): [SQLScriptId, ScriptLanguage] => [
            id,
            getScriptLanguage(script),
          ]),
        ),
    ),
  );
}

export function useSqlScriptNameMap(): Map<SQLScriptId, string> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.sqlScripts).map(([id, script]): [SQLScriptId, string] => [
            id,
            script.name,
          ]),
        ),
    ),
  );
}

export function useTabReactiveState<T extends AnyTab>(
  tabId: TabId,
  tabType: T['type'],
): TabReactiveState<T> {
  return useAppStore(
    useShallow((state) => {
      const tab = state.tabs.get(tabId);

      if (!tab) {
        throw new Error(`Tried opening a tab with unknown id: ${tabId}. Please report this bug.`);
      }

      if (tab.type !== tabType) {
        throw new Error(
          `Tab type mismatch. Expected \`${tabType}\`, got: \`${tab.type}\`. Please report this bug.`,
        );
      }

      const { dataViewStateCache: _, ...rest } = tab;

      return rest as TabReactiveState<T>;
    }),
  );
}

export function useTabIconMap(): Map<TabId, IconType> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.tabs).map(([id, tab]): [TabId, IconType] => [
            id,
            getTabIcon(tab, state.dataSources),
          ]),
        ),
    ),
  );
}

export function useTabNameMap(): Map<TabId, string> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(
          Array.from(state.tabs).map(([id, tab]): [TabId, string] => [
            id,
            getTabName(
              tab,
              state.sqlScripts,
              state.dataSources,
              state.localEntries,
              state.comparisons,
            ),
          ]),
        ),
    ),
  );
}

export function useTabTypeMap(): Map<TabId, TabType> {
  return useAppStore(
    useShallow(
      (state) =>
        new Map(Array.from(state.tabs).map(([id, tab]): [TabId, TabType] => [id, tab.type])),
    ),
  );
}

// Tab execution error selectors
export function useTabExecutionError(tabId: TabId): TabExecutionError | undefined {
  return useAppStore((state) => state.tabExecutionErrors.get(tabId));
}

export function useActiveTabExecutionError(): TabExecutionError | undefined {
  return useAppStore((state) => {
    if (!state.activeTabId) return undefined;
    return state.tabExecutionErrors.get(state.activeTabId);
  });
}

export function useTabHasError(tabId: TabId): boolean {
  return useAppStore((state) => state.tabExecutionErrors.has(tabId));
}

export function useTabExecutionErrorsMap(): Map<TabId, TabExecutionError> {
  return useAppStore(useShallow((state) => new Map(state.tabExecutionErrors)));
}

const updateComparisonInternal = (
  comparisonId: ComparisonId,
  updater: (comparison: Comparison) => Comparison,
  action: string,
): Comparison | null => {
  let updatedComparison: Comparison | null = null;

  useAppStore.setState(
    (state) => {
      const comparison = state.comparisons.get(comparisonId);
      if (!comparison) return state;

      updatedComparison = updater(comparison);
      const comparisons = new Map(state.comparisons);
      comparisons.set(comparisonId, updatedComparison);

      return { comparisons };
    },
    undefined,
    action,
  );

  return updatedComparison;
};

const updateComparisonTabInternal = (
  tabId: TabId,
  updater: (tab: ComparisonTab) => ComparisonTab,
  action: string,
): ComparisonTab | null => {
  let updatedTab: ComparisonTab | null = null;

  useAppStore.setState(
    (state) => {
      const tab = state.tabs.get(tabId);
      if (!tab || tab.type !== 'comparison') return state;

      updatedTab = updater(tab);
      const tabs = new Map(state.tabs);
      tabs.set(tabId, updatedTab);

      return { tabs };
    },
    undefined,
    action,
  );

  return updatedTab;
};

export const createComparison = (comparison: Comparison): void => {
  useAppStore.setState(
    (state) => ({
      comparisons: new Map(state.comparisons).set(comparison.id, comparison),
    }),
    undefined,
    'AppStore/createComparison',
  );
};

export const updateComparisonConfig = (
  comparisonId: ComparisonId,
  config: ComparisonConfig,
): Comparison | null =>
  updateComparisonInternal(
    comparisonId,
    (comparison) => ({ ...comparison, config }),
    'AppStore/updateComparisonConfig',
  );

export const clearComparisonResults = (
  comparisonId: ComparisonId,
): { comparison: Comparison; tabIds: TabId[] } | null => {
  let result: { comparison: Comparison; tabIds: TabId[] } | null = null;

  useAppStore.setState(
    (state) => {
      const comparison = state.comparisons.get(comparisonId);
      if (!comparison) return state;

      const updatedComparison: Comparison = {
        ...comparison,
        resultsTableName: null,
        lastExecutionTime: null,
        lastRunAt: null,
      };
      const comparisons = new Map(state.comparisons);
      comparisons.set(comparisonId, updatedComparison);

      const tabs = new Map(state.tabs);
      const tabIds: TabId[] = [];

      for (const [tabId, tab] of state.tabs.entries()) {
        if (tab.type === 'comparison' && tab.comparisonId === comparisonId) {
          const updatedTab: ComparisonTab = {
            ...tab,
            viewingResults: false,
            comparisonResultsTable: null,
            lastExecutionTime: null,
          };
          tabs.set(tabId, updatedTab);
          tabIds.push(tabId);
        }
      }

      result = { comparison: updatedComparison, tabIds };

      return { comparisons, tabs };
    },
    undefined,
    'AppStore/clearComparisonResults',
  );

  return result;
};

export const updateComparisonSchemaAnalysis = (
  comparisonId: ComparisonId,
  schemaComparison: SchemaComparisonResult | null,
): Comparison | null =>
  updateComparisonInternal(
    comparisonId,
    (comparison) => ({ ...comparison, schemaComparison }),
    'AppStore/updateComparisonSchemaAnalysis',
  );

export const renameComparison = (comparisonId: ComparisonId, name: string): Comparison | null =>
  updateComparisonInternal(
    comparisonId,
    (comparison) => ({ ...comparison, name }),
    'AppStore/renameComparison',
  );

export const updateComparisonExecutionTime = (
  comparisonId: ComparisonId,
  timestamp: number,
): Comparison | null =>
  updateComparisonInternal(
    comparisonId,
    (comparison) => ({
      ...comparison,
      lastExecutionTime: timestamp,
      lastRunAt: new Date().toISOString(),
    }),
    'AppStore/updateComparisonExecutionTime',
  );

export const updateComparisonResultsTable = (
  comparisonId: ComparisonId,
  resultsTableName: string | null,
): Comparison | null =>
  updateComparisonInternal(
    comparisonId,
    (comparison) => ({ ...comparison, resultsTableName }),
    'AppStore/updateComparisonResultsTable',
  );

export const deleteComparisons = (
  comparisonIds: Iterable<ComparisonId>,
): CloseTabsResult & { tabIds: TabId[] } => {
  let result: CloseTabsResult & { tabIds: TabId[] } = {
    activeTabId: null,
    previewTabId: null,
    tabOrder: [],
    tabIds: [],
  };

  useAppStore.setState(
    (state) => {
      const comparisonIdsToDeleteSet = new Set(comparisonIds);
      const comparisons = deleteComparisonImpl(comparisonIdsToDeleteSet, state.comparisons);
      const tabIds: TabId[] = [];

      for (const [tabId, tab] of state.tabs.entries()) {
        if (tab.type === 'comparison' && comparisonIdsToDeleteSet.has(tab.comparisonId)) {
          tabIds.push(tabId);
        }
      }

      let tabs = state.tabs;
      let tabOrder = state.tabOrder;
      let activeTabId = state.activeTabId;
      let previewTabId = state.previewTabId;

      if (tabIds.length > 0) {
        const next = deleteTabImpl({
          deleteTabIds: tabIds,
          tabs: state.tabs,
          tabOrder: state.tabOrder,
          activeTabId: state.activeTabId,
          previewTabId: state.previewTabId,
        });

        tabs = next.newTabs;
        tabOrder = next.newTabOrder;
        activeTabId = next.newActiveTabId;
        previewTabId = next.newPreviewTabId;
      }

      result = { activeTabId, previewTabId, tabOrder, tabIds };

      return {
        comparisons,
        tabs,
        tabOrder,
        activeTabId,
        previewTabId,
      };
    },
    undefined,
    'AppStore/deleteComparison',
  );

  return result;
};

export const createTabFromComparison = (
  tab: ComparisonTab,
  activeTabId?: TabId | null,
): { activeTabId: TabId | null; tabOrder: TabId[] } => {
  let result: { activeTabId: TabId | null; tabOrder: TabId[] } = {
    activeTabId: null,
    tabOrder: [],
  };

  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs).set(tab.id, tab);
      const tabOrder = [...state.tabOrder, tab.id];
      const nextActiveTabId = activeTabId === undefined ? state.activeTabId : activeTabId;
      result = { activeTabId: nextActiveTabId, tabOrder };

      return {
        activeTabId: nextActiveTabId,
        tabs,
        tabOrder,
      };
    },
    undefined,
    'AppStore/createTabFromComparison',
  );

  return result;
};

export const setComparisonViewingResults = (
  tabId: TabId,
  viewingResults: boolean,
): ComparisonTab | null =>
  updateComparisonTabInternal(
    tabId,
    (tab) => ({ ...tab, viewingResults }),
    'AppStore/setComparisonViewingResults',
  );

export const setComparisonExecutionTime = (tabId: TabId, timestamp: number): ComparisonTab | null =>
  updateComparisonTabInternal(
    tabId,
    (tab) => ({ ...tab, lastExecutionTime: timestamp }),
    'AppStore/setComparisonExecutionTime',
  );

export const setComparisonResultsTable = (
  tabId: TabId,
  comparisonResultsTable: string | null,
): ComparisonTab | null =>
  updateComparisonTabInternal(
    tabId,
    (tab) => ({ ...tab, comparisonResultsTable }),
    'AppStore/setComparisonResultsTable',
  );

export const startComparisonSourceSelection = (callback: SourceSelectionCallback): void => {
  useAppStore.setState(
    {
      comparisonSourceSelectionCallback: callback,
      spotlightView: 'dataSources',
    },
    undefined,
    'AppStore/startComparisonSourceSelection',
  );
};

export const clearComparisonSourceSelectionCallback = (): void => {
  useAppStore.setState(
    { comparisonSourceSelectionCallback: null },
    undefined,
    'AppStore/clearComparisonSourceSelectionCallback',
  );
};

// Simple actions / setters that are not "big" enough to go to controllers
export const setAppLoadState = (appState: AppLoadState) => {
  useAppStore.setState({ appLoadState: appState }, undefined, 'AppStore/setAppLoadState');
};

export const setIDbConn = (iDbConn: IDBPDatabase<AppIdbSchema>) => {
  useAppStore.setState({ _iDbConn: iDbConn }, undefined, 'AppStore/setIDbConn');
};

export const setDuckDBFunctions = (functions: DBFunctionsMetadata[]) => {
  useAppStore.setState({ duckDBFunctions: functions }, undefined, 'AppStore/setDuckDBFunctions');
};

export const createTab = (tab: AnyTab, activeTabId?: TabId | null): TabId[] => {
  let nextTabOrder: TabId[] = [];

  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs).set(tab.id, tab);
      const tabOrder = [...state.tabOrder, tab.id];
      nextTabOrder = tabOrder;

      return activeTabId === undefined ? { tabs, tabOrder } : { tabs, tabOrder, activeTabId };
    },
    undefined,
    'AppStore/createTab',
  );

  return nextTabOrder;
};

export const updateTabDataViewStaleDataCache = (tab: AnyTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateTabDataViewStaleDataCache',
  );
};

export const updateTabDataViewColumnSizesCache = (tab: AnyTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateTabDataViewColumnSizesCache',
  );
};

export const updateTabDataViewDataPageCache = (tab: AnyTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateTabDataViewDataPageCache',
  );
};

export const updateScriptTabLastExecutedQuery = (tab: ScriptTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateScriptTabLastExecutedQuery',
  );
};

export const updateScriptTabLayout = (tab: ScriptTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateScriptTabLayout',
  );
};

export const updateTabViewMode = (tab: AnyTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateTabViewMode',
  );
};

export const updateTabChartConfig = (tab: AnyTab): void => {
  useAppStore.setState(
    (state) => {
      const tabs = new Map(state.tabs);
      tabs.set(tab.id, tab);
      return { tabs };
    },
    undefined,
    'AppStore/updateTabChartConfig',
  );
};

export const setActiveTab = (tabId: TabId | null): void => {
  useAppStore.setState({ activeTabId: tabId }, undefined, 'AppStore/setActiveTab');
};

export const setPreviewTab = (tabId: TabId | null): void => {
  useAppStore.setState({ previewTabId: tabId }, undefined, 'AppStore/setPreviewTab');
};

type CloseTabsResult = {
  activeTabId: TabId | null;
  previewTabId: TabId | null;
  tabOrder: TabId[];
};

export const replacePreviewTab = (previewTabId: TabId, tabId: TabId): CloseTabsResult => {
  let result: CloseTabsResult = {
    activeTabId: null,
    previewTabId: tabId,
    tabOrder: [],
  };

  useAppStore.setState(
    (state) => {
      const { newTabs, newTabOrder, newActiveTabId } = deleteTabImpl({
        deleteTabIds: [previewTabId],
        tabs: state.tabs,
        tabOrder: state.tabOrder,
        activeTabId: state.activeTabId,
        previewTabId: state.previewTabId,
      });

      result = {
        activeTabId: newActiveTabId,
        previewTabId: tabId,
        tabOrder: newTabOrder,
      };

      return {
        tabs: newTabs,
        tabOrder: newTabOrder,
        activeTabId: newActiveTabId,
        previewTabId: tabId,
      };
    },
    undefined,
    'AppStore/replacePreviewTab',
  );

  return result;
};

export const reorderTabs = (tabOrder: TabId[]): void => {
  useAppStore.setState({ tabOrder }, undefined, 'AppStore/reorderTabs');
};

export const closeTabs = (tabIds: TabId[]): CloseTabsResult => {
  let result: CloseTabsResult = {
    activeTabId: null,
    previewTabId: null,
    tabOrder: [],
  };

  useAppStore.setState(
    (state) => {
      const { newTabs, newTabOrder, newActiveTabId, newPreviewTabId } = deleteTabImpl({
        deleteTabIds: tabIds,
        tabs: state.tabs,
        tabOrder: state.tabOrder,
        activeTabId: state.activeTabId,
        previewTabId: state.previewTabId,
      });

      const tabExecutionErrors = new Map(state.tabExecutionErrors);
      tabIds.forEach((tabId) => tabExecutionErrors.delete(tabId));

      result = {
        activeTabId: newActiveTabId,
        previewTabId: newPreviewTabId,
        tabOrder: newTabOrder,
      };

      return {
        tabs: newTabs,
        tabOrder: newTabOrder,
        activeTabId: newActiveTabId,
        previewTabId: newPreviewTabId,
        tabExecutionErrors,
      };
    },
    undefined,
    'AppStore/closeTabs',
  );

  return result;
};

export const markTabExecutionError = (tabId: TabId, error: TabExecutionError): void => {
  useAppStore.setState(
    (state) => {
      const tabExecutionErrors = new Map(state.tabExecutionErrors);
      tabExecutionErrors.set(tabId, error);
      return { tabExecutionErrors };
    },
    undefined,
    'AppStore/markTabExecutionError',
  );
};

export const clearTabExecutionError = (tabId: TabId): void => {
  if (!useAppStore.getState().tabExecutionErrors.has(tabId)) return;

  useAppStore.setState(
    (state) => {
      const tabExecutionErrors = new Map(state.tabExecutionErrors);
      tabExecutionErrors.delete(tabId);
      return { tabExecutionErrors };
    },
    undefined,
    'AppStore/clearTabExecutionError',
  );
};

export const clearAllTabExecutionErrors = (): void => {
  useAppStore.setState(
    { tabExecutionErrors: new Map() },
    undefined,
    'AppStore/clearAllTabExecutionErrors',
  );
};

export const setScriptSession = (scriptId: SQLScriptId, session: SQLScriptSession) => {
  useAppStore.setState(
    (state) => {
      const sqlScriptSessions = new Map(state.sqlScriptSessions);
      sqlScriptSessions.set(scriptId, { ...session, scriptId });
      return { sqlScriptSessions };
    },
    undefined,
    'AppStore/setScriptSession',
  );

  const iDbConn = useAppStore.getState()._iDbConn;
  if (iDbConn) {
    persistPutSqlScriptSession(iDbConn, { ...session, scriptId }).catch((error) => {
      console.error('Failed to persist SQL script session:', error);
    });
  }
};

export const markTransient = (scriptId: SQLScriptId, isTransient: boolean = true) => {
  useAppStore.setState(
    (state) => {
      const previous = state.sqlScriptSessions.get(scriptId) ?? {
        scriptId,
        currentCatalog: PERSISTENT_DB_NAME,
        currentSchema: 'main',
        searchPath: null,
        isTransient: false,
      };
      const sqlScriptSessions = new Map(state.sqlScriptSessions);
      sqlScriptSessions.set(scriptId, { ...previous, isTransient });
      return { sqlScriptSessions };
    },
    undefined,
    'AppStore/markTransient',
  );
};

export const clearTransient = (scriptId: SQLScriptId) => {
  markTransient(scriptId, false);
};

export const setPendingConvert = (tabId: TabId, format: ExportFormat) => {
  useAppStore.setState(
    { pendingConvert: { tabId, format } },
    undefined,
    'AppStore/setPendingConvert',
  );
};

export const clearPendingConvert = () => {
  useAppStore.setState({ pendingConvert: null }, undefined, 'AppStore/clearPendingConvert');
};

export const resetAppState = async () => {
  const { _iDbConn: iDbConn, appLoadState } = useAppStore.getState();

  // Drop all table data first
  if (iDbConn) {
    await resetAppData(iDbConn);
  }

  // Reset the store to its initial state except for the iDbConn and appLoadState
  useAppStore.setState(
    { ...initialState, _iDbConn: iDbConn, appLoadState },
    undefined,
    'AppStore/resetAppState',
  );
};
