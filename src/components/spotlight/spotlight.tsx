import { showError, showWarning } from '@components/app-notifications';
import { NamedIcon } from '@components/named-icon';
import { formatAndApplyPrqlScript } from '@controllers/prql-formatter';
import { formatAndApplySQLScript } from '@controllers/sql-formatter';
import { createSQLScript } from '@controllers/sql-script';
import {
  getOrCreateTabFromLocalDBObject,
  getOrCreateTabFromFlatFileDataSource,
  getOrCreateTabFromScript,
  deleteTab,
} from '@controllers/tab';
import {
  getOrCreateTabFromComparison,
  createComparisonTab,
} from '@controllers/tab/comparison-tab-controller';
import { useOpenDataWizardModal } from '@features/datasource-wizard/utils';
import { ImportScriptModalContent } from '@features/script-import';
import { useAddLocalFilesOrFolders } from '@hooks/use-add-local-files-folders';
import { useEditorPreferences } from '@hooks/use-editor-preferences';
import { useOsModifierIcon } from '@hooks/use-os-modifier-icon';
import { Group, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import { Spotlight } from '@mantine/spotlight';
import { APP_DESKTOP_DOWNLOAD_URL, APP_DOCS_URL, APP_OPEN_ISSUES_URL } from '@models/app-urls';
import { SYSTEM_DATABASE_NAME } from '@models/data-source';
import { useAppStore, useProtectedViews } from '@store/app-store';
import {
  IconDatabase,
  IconCode,
  IconPlus,
  IconFileImport,
  IconFilePlus,
  IconFolderPlus,
  IconDatabasePlus,
  IconDeviceDesktopDown,
  IconSettings,
  IconFileSad,
  IconBooks,
  IconKeyboard,
  IconLayoutGridRemove,
  IconLayoutNavbarCollapse,
  IconScale,
  IconMap,
  IconMapOff,
} from '@tabler/icons-react';
import {
  isDuckLakeCatalog,
  isIcebergCatalog,
  isLocalDatabase,
  isMotherDuckConnection,
  isQuackConnection,
  isRemoteDatabase,
} from '@utils/data-source';
import { fileSystemService } from '@utils/file-system-adapter';
import { importSQLFiles } from '@utils/import-script-file';
import { getFlatFileDataSourceName } from '@utils/navigation';
import { getScriptFileName, getScriptLanguage } from '@utils/script-language';
import {
  getDataSourceAccessTime,
  getScriptAccessTime,
  getTableAccessTime,
} from '@utils/table-access';
import { setDataTestId } from '@utils/test-id';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { SpotlightBreadcrumbs } from './components';
import { renderActionsGroup } from './components/action';
import {
  DATA_SOURCE_GROUP_DISPLAY_NAME,
  ICON_CLASSES,
  SCRIPT_DISPLAY_NAME,
  SCRIPT_GROUP_DISPLAY_NAME,
  COMPARISON_GROUP_DISPLAY_NAME,
  SEARCH_PREFIXES,
  SEARCH_SUFFIXES,
} from './consts';
import { Action, SpotlightView } from './model';
import {
  getSpotlightSearchPlaceholder,
  filterActions,
  getSearchTermFromValue,
  sortActionsByLRU,
} from './utils';

const CREATE_NAMED_SCRIPT_ID = 'script-create-new';

/**
 * Filter list of script actions by search value and
 * ensures that the list is never empty, by adding a
 * fallback to create a new script action (with the serach term or default name)
 */
const getFilteredScriptActions = (
  scriptActions: Action[],
  searchValue: string,
  fallbackForEmpty: boolean,
) => {
  const filteredActions = filterActions(scriptActions, searchValue, { preserveOrder: true });

  // If we no results - add create new script action
  if (filteredActions.length === 0 && fallbackForEmpty) {
    const name = getSearchTermFromValue(searchValue);
    return [
      {
        id: CREATE_NAMED_SCRIPT_ID,
        label: `Create ${name ? `"${name}"` : 'new'} ${SCRIPT_DISPLAY_NAME.toLowerCase()}`,
        icon: <IconPlus size={20} className={ICON_CLASSES} />,
        handler: () => {
          const newEmptyScript = createSQLScript(name);
          getOrCreateTabFromScript(newEmptyScript, true);
          Spotlight.close();
        },
      },
    ];
  }
  return filteredActions;
};

export const SpotlightMenu = () => {
  /**
   * Common hooks
   */

  const navigate = useNavigate();
  const location = useLocation();
  const openImportScriptModal = () => {
    const id = modals.open({
      size: 600,
      withCloseButton: false,
      children: <ImportScriptModalContent onClose={() => modals.close(id)} />,
    });
  };

  const { handleAddFile, handleAddFolder } = useAddLocalFilesOrFolders();
  const { command, option, control } = useOsModifierIcon();
  const { openDataWizardModal } = useOpenDataWizardModal();
  const { preferences, updatePreference } = useEditorPreferences();

  /**
   * Store access
   */
  const sqlScripts = useAppStore.use.sqlScripts();
  const comparisonsMap = useAppStore.use.comparisons();
  const dataSources = useAppStore.use.dataSources();
  const databaseMetadata = useAppStore.use.databaseMetadata();
  const localEntries = useAppStore.use.localEntries();
  const dataSourceAccessTimes = useAppStore.use.dataSourceAccessTimes();
  const scriptAccessTimes = useAppStore.use.scriptAccessTimes();
  const tableAccessTimes = useAppStore.use.tableAccessTimes();
  const comparisonSourceSelectionCallback = useAppStore.use.comparisonSourceSelectionCallback();
  const protectedViews = useProtectedViews();

  /**
   * Local state
   */
  const [searchValue, setSearchValue] = useState('');
  const spotlightView = useAppStore.use.spotlightView();
  const setSpotlightView = useCallback((view: SpotlightView) => {
    useAppStore.setState({ spotlightView: view });
  }, []);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // If the menu opened another tab, the focus belongs there and not where it came from.
  const activeTabId = useAppStore.use.activeTabId();
  const [tabIdBefore, setTabIdBefore] = useState(activeTabId);

  const resetSpotlight = () => {
    setSpotlightView('home');
    Spotlight.close();
    // Clear comparison source selection callback if it exists
    if (comparisonSourceSelectionCallback) {
      useAppStore.setState({ comparisonSourceSelectionCallback: null });
    }
  };

  const ensureHome = () => {
    if (location.pathname !== '/') {
      navigate('/');
    }
  };

  const navigateActions: Action[] = [
    {
      id: 'data-sources',
      label: 'Data Sources',
      handler: () => setSpotlightView('dataSources'),
      icon: <IconDatabase size={20} className={ICON_CLASSES} />,
    },
    {
      id: 'scripts',
      label: SCRIPT_GROUP_DISPLAY_NAME,
      handler: () => setSpotlightView('scripts'),
      icon: <IconCode size={20} className={ICON_CLASSES} />,
    },
    {
      id: 'settings',
      label: 'Settings',
      handler: () => {
        if (location.pathname !== '/settings') {
          navigate('/settings');
        }
        Spotlight.close();
      },
      icon: <IconSettings size={20} className={ICON_CLASSES} />,
    },
  ];

  // Build and sort data source actions (memoized to avoid re-computing on every render)
  const sortedDataSourceActions = useMemo(() => {
    const dataSourceActions: Action[] = [];

    for (const dataSource of dataSources.values()) {
      if (isIcebergCatalog(dataSource)) {
        // For iceberg catalogs, use catalogAlias for metadata lookup
        const dbMetadata = databaseMetadata.get(dataSource.catalogAlias);
        if (!dbMetadata) {
          continue;
        }

        dbMetadata.schemas.forEach((schema) => {
          schema.objects.forEach((tableOrView) => {
            const tableLastUsed = getTableAccessTime(
              dataSource.catalogAlias,
              schema.name,
              tableOrView.name,
            );
            const dataSourceLastUsed = getDataSourceAccessTime(dataSource.id);
            const lastUsed = tableLastUsed > 0 ? tableLastUsed : dataSourceLastUsed;

            dataSourceActions.push({
              id: `open-data-source-${dataSource.id}-${schema.name}-${tableOrView.type}-${tableOrView.name}`,
              label: tableOrView.label,
              description: `${dataSource.catalogAlias}.${schema.name}`,
              icon: (
                <NamedIcon
                  iconType={tableOrView.type === 'table' ? 'db-table' : 'db-view'}
                  size={20}
                  className={ICON_CLASSES}
                />
              ),
              metadata: { lastUsed },
              handler: () => {
                if (comparisonSourceSelectionCallback) {
                  comparisonSourceSelectionCallback(dataSource, schema.name, tableOrView.name);
                  Spotlight.close();
                } else {
                  getOrCreateTabFromLocalDBObject(
                    dataSource,
                    schema.name,
                    tableOrView.name,
                    tableOrView.type,
                    true,
                  );
                  Spotlight.close();
                  ensureHome();
                }
              },
            });
          });
        });

        continue;
      }

      if (isDuckLakeCatalog(dataSource)) {
        const dbMetadata = databaseMetadata.get(dataSource.catalogAlias);
        if (!dbMetadata) {
          continue;
        }

        dbMetadata.schemas.forEach((schema) => {
          schema.objects.forEach((tableOrView) => {
            const tableLastUsed = getTableAccessTime(
              dataSource.catalogAlias,
              schema.name,
              tableOrView.name,
            );
            const dataSourceLastUsed = getDataSourceAccessTime(dataSource.id);
            const lastUsed = tableLastUsed > 0 ? tableLastUsed : dataSourceLastUsed;

            dataSourceActions.push({
              id: `open-data-source-${dataSource.id}-${schema.name}-${tableOrView.type}-${tableOrView.name}`,
              label: tableOrView.label,
              description: `${dataSource.catalogAlias}.${schema.name}`,
              icon: (
                <NamedIcon
                  iconType={tableOrView.type === 'table' ? 'db-table' : 'db-view'}
                  size={20}
                  className={ICON_CLASSES}
                />
              ),
              metadata: { lastUsed },
              handler: () => {
                if (comparisonSourceSelectionCallback) {
                  comparisonSourceSelectionCallback(dataSource, schema.name, tableOrView.name);
                  Spotlight.close();
                } else {
                  getOrCreateTabFromLocalDBObject(
                    dataSource,
                    schema.name,
                    tableOrView.name,
                    tableOrView.type,
                    true,
                  );
                  Spotlight.close();
                  ensureHome();
                }
              },
            });
          });
        });

        continue;
      }

      if (
        isLocalDatabase(dataSource) ||
        isRemoteDatabase(dataSource) ||
        isQuackConnection(dataSource)
      ) {
        // For databases we need to read all tables and views from metadata
        const dbMetadata = databaseMetadata.get(dataSource.dbName);
        const isSystemDatabase =
          isLocalDatabase(dataSource) && dataSource.dbName === SYSTEM_DATABASE_NAME;

        if (!dbMetadata) {
          continue;
        }

        dbMetadata.schemas.forEach((schema) => {
          schema.objects.forEach((tableOrView) => {
            if (isSystemDatabase && protectedViews.has(tableOrView.name)) {
              return;
            }

            const tableLastUsed = getTableAccessTime(
              dataSource.dbName,
              schema.name,
              tableOrView.name,
            );
            const dataSourceLastUsed = getDataSourceAccessTime(dataSource.id);
            const lastUsed = tableLastUsed > 0 ? tableLastUsed : dataSourceLastUsed;

            dataSourceActions.push({
              id: `open-data-source-${dataSource.id}-${schema.name}-${tableOrView.type}-${tableOrView.name}`,
              label: tableOrView.label,
              description: `${dataSource.dbName}.${schema.name}`,
              icon: (
                <NamedIcon
                  iconType={tableOrView.type === 'table' ? 'db-table' : 'db-view'}
                  size={20}
                  className={ICON_CLASSES}
                />
              ),
              metadata: { lastUsed },
              handler: () => {
                // Check if we're in comparison source selection mode
                if (comparisonSourceSelectionCallback) {
                  comparisonSourceSelectionCallback(dataSource, schema.name, tableOrView.name);
                  Spotlight.close();
                } else {
                  // Normal mode - open a tab
                  getOrCreateTabFromLocalDBObject(
                    dataSource,
                    schema.name,
                    tableOrView.name,
                    tableOrView.type,
                    true,
                  );
                  Spotlight.close();
                  ensureHome();
                }
              },
            });
          });
        });

        continue;
      }

      // MotherDuck connections are not shown as individual spotlight entries
      if (isMotherDuckConnection(dataSource)) {
        continue;
      }

      // Flat file data sources
      dataSourceActions.push({
        id: `open-data-source-${dataSource.id}`,
        label: getFlatFileDataSourceName(dataSource, localEntries),
        icon: <NamedIcon iconType={dataSource.type} size={20} className={ICON_CLASSES} />,
        metadata: { lastUsed: getDataSourceAccessTime(dataSource.id) },
        handler: () => {
          // Check if we're in comparison source selection mode
          if (comparisonSourceSelectionCallback) {
            comparisonSourceSelectionCallback(dataSource);
            Spotlight.close();
          } else {
            // Normal mode - open a tab
            getOrCreateTabFromFlatFileDataSource(dataSource, true);
            Spotlight.close();
            ensureHome();
          }
        },
      });
    }

    return sortActionsByLRU(dataSourceActions);
  }, [
    dataSources,
    databaseMetadata,
    localEntries,
    protectedViews,
    comparisonSourceSelectionCallback,
    dataSourceAccessTimes,
    tableAccessTimes,
  ]);

  const sortedScriptActions = useMemo(() => {
    const scriptActions = Array.from(sqlScripts.values()).map((script) => ({
      id: `open-script-${script.id}`,
      label: getScriptFileName(script),
      icon: <NamedIcon iconType="code-file" size={20} className={ICON_CLASSES} />,
      metadata: { lastUsed: getScriptAccessTime(script.id) },
      handler: () => {
        getOrCreateTabFromScript(script.id, true);
        Spotlight.close();
        ensureHome();
      },
    }));

    return sortActionsByLRU(scriptActions);
  }, [sqlScripts, scriptAccessTimes]);

  const comparisonActions: Action[] = Array.from(comparisonsMap.values()).map((comparison) => ({
    id: `open-comparison-${comparison.id}`,
    label: comparison.name,
    icon: <NamedIcon iconType="comparison" size={20} className={ICON_CLASSES} />,
    handler: () => {
      getOrCreateTabFromComparison(comparison.id, true);
      Spotlight.close();
      ensureHome();
    },
  }));

  const browserInfo = fileSystemService.getBrowserInfo();
  const dataSourceGroupActions: Action[] = [
    {
      id: 'add-file',
      label: 'Add File',
      icon: <IconFilePlus size={20} className={ICON_CLASSES} />,
      hotkey: [control, 'F'],
      handler: () => {
        handleAddFile();
        resetSpotlight();
        ensureHome();
      },
    },
    // Only show Add Folder for browsers with full File System Access API support
    ...(browserInfo.level === 'full'
      ? [
          {
            id: 'add-folder',
            label: 'Add Folder',
            icon: <IconFolderPlus size={20} className={ICON_CLASSES} />,
            hotkey: [option, command, 'F'],
            handler: async () => {
              resetSpotlight();
              await handleAddFolder();
              ensureHome();
            },
          },
        ]
      : []),
    {
      id: 'add-remote-database',
      label: 'Add Remote Database',
      icon: <IconDatabasePlus size={20} className={ICON_CLASSES} />,
      hotkey: [control, 'D'],
      handler: () => {
        openDataWizardModal('remote-config');
        resetSpotlight();
        ensureHome();
      },
    },
  ];

  const scriptGroupActions: Action[] = [
    {
      id: 'create-new-script',
      label: `New ${SCRIPT_DISPLAY_NAME}`,
      icon: <IconPlus size={20} className={ICON_CLASSES} />,
      hotkey: [control, option, 'N'],
      handler: async () => {
        const newEmptyScript = createSQLScript();
        getOrCreateTabFromScript(newEmptyScript, true);
        resetSpotlight();
        ensureHome();
      },
    },
    {
      id: 'create-new-prql-script',
      label: `New PRQL ${SCRIPT_DISPLAY_NAME}`,
      icon: <IconPlus size={20} className={ICON_CLASSES} />,
      handler: () => {
        getOrCreateTabFromScript(createSQLScript('query', '', 'prql'), true);
        resetSpotlight();
        ensureHome();
      },
    },
    {
      id: 'create-new-comparison',
      label: 'New Comparison',
      icon: <IconScale size={20} className={ICON_CLASSES} />,
      hotkey: [control, option, 'C'],
      handler: async () => {
        createComparisonTab({ setActive: true });
        resetSpotlight();
        ensureHome();
      },
    },
    {
      id: 'import-script',
      label: 'Import Queries',
      icon: <IconFileImport size={20} className={ICON_CLASSES} />,
      hotkey: [control, 'I'],
      handler: async () => {
        importSQLFiles();
        resetSpotlight();
        ensureHome();
      },
    },
    {
      id: 'import-script-from-url',
      label: 'Import From URL',
      icon: <IconFileImport size={20} className={ICON_CLASSES} />,
      handler: () => {
        openImportScriptModal();
        resetSpotlight();
      },
    },
    {
      id: 'format-sql',
      label: 'Format Query',
      icon: <IconCode size={20} className={ICON_CLASSES} />,
      hotkey: [control, 'Shift', 'F'],
      handler: () => {
        // Get the active tab and check if it's a script tab
        const { activeTabId, tabs, sqlScripts: scripts } = useAppStore.getState();
        if (!activeTabId) {
          showError({
            title: 'No active tab',
            message: '',
            autoClose: 2000,
          });
          Spotlight.close();
          return;
        }

        const activeTab = tabs.get(activeTabId);
        if (!activeTab || activeTab.type !== 'script') {
          showWarning({
            title: 'Formatting is only available in query tabs',
            message: '',
            autoClose: 3000,
          });
          Spotlight.close();
          return;
        }

        const sqlScript = scripts.get(activeTab.sqlScriptId);
        if (!sqlScript) {
          showError({
            title: 'No SQL script found',
            message: '',
            autoClose: 2000,
          });
          Spotlight.close();
          return;
        }

        if (getScriptLanguage(sqlScript) === 'prql') {
          formatAndApplyPrqlScript(sqlScript);
        } else {
          formatAndApplySQLScript(sqlScript);
        }
        Spotlight.close();
      },
    },
  ];

  const helpGroupActions: Action[] = [
    {
      id: 'documentation',
      label: 'Documentation',
      icon: <IconBooks size={20} className={ICON_CLASSES} />,
      handler: () => {
        window.open(APP_DOCS_URL, '_blank', 'noopener,noreferrer');
      },
    },
    {
      id: 'desktop-app',
      label: 'Get the Desktop App',
      icon: <IconDeviceDesktopDown size={20} className={ICON_CLASSES} />,
      handler: () => {
        window.open(APP_DESKTOP_DOWNLOAD_URL, '_blank', 'noopener,noreferrer');
      },
    },
    {
      id: 'report-issue',
      label: 'Report an Issue',
      icon: <IconFileSad size={20} className={ICON_CLASSES} />,
      handler: () => {
        window.open(APP_OPEN_ISSUES_URL, '_blank', 'noopener,noreferrer');
      },
    },
    {
      id: 'keyboard-shortcuts',
      label: 'Keyboard Shortcuts',
      icon: <IconKeyboard size={20} className={ICON_CLASSES} />,
      disabled: true,

      handler: () => {},
    },
  ];

  const tabActions: Action[] = [
    {
      id: 'close-all-tabs',
      label: 'Close All Tabs',
      icon: <IconLayoutGridRemove size={20} className={ICON_CLASSES} />,
      handler: async () => {
        const { tabOrder } = useAppStore.getState();
        if (tabOrder.length > 0) {
          await deleteTab(tabOrder);
        }
        Spotlight.close();
      },
    },
    {
      id: 'close-all-but-active-tab',
      label: 'Close All But Active Tab',
      icon: <IconLayoutNavbarCollapse size={20} className={ICON_CLASSES} />,
      handler: async () => {
        const { tabOrder, activeTabId } = useAppStore.getState();
        if (tabOrder.length > 0 && activeTabId) {
          const tabsToClose = tabOrder.filter((tabId) => tabId !== activeTabId);
          if (tabsToClose.length > 0) {
            await deleteTab(tabsToClose);
          }
        }
        Spotlight.close();
      },
    },
  ];

  const editorActions: Action[] = [
    {
      id: 'toggle-minimap',
      label: preferences.minimap ? 'Hide Minimap' : 'Show Minimap',
      icon: preferences.minimap ? (
        <IconMapOff size={20} className={ICON_CLASSES} />
      ) : (
        <IconMap size={20} className={ICON_CLASSES} />
      ),
      handler: () => {
        updatePreference('minimap', !preferences.minimap);
        Spotlight.close();
      },
    },
  ];

  const quickActions: Action[] = [
    ...scriptGroupActions,
    ...dataSourceGroupActions,
    ...tabActions,
    ...editorActions,
  ];

  const searchModeActions: Action[] = [
    {
      id: 'search-scripts',
      label: `Search for ${SCRIPT_GROUP_DISPLAY_NAME}`,
      hotkey: [SEARCH_PREFIXES.script],
      handler: () => {
        setSearchValue(SEARCH_PREFIXES.script);
        searchInputRef.current?.focus();
      },
    },
    {
      id: 'search-data-sources',
      label: `Search for ${DATA_SOURCE_GROUP_DISPLAY_NAME}`,
      hotkey: [SEARCH_PREFIXES.dataSource],
      handler: () => {
        setSearchValue(SEARCH_PREFIXES.dataSource);
        searchInputRef.current?.focus();
      },
    },
  ];

  const renderHomeView = () => {
    const filteredQuickActions = filterActions(quickActions, searchValue);
    const filteredNavigateActions = filterActions(navigateActions, searchValue);
    const filteredHelpActions = filterActions(helpGroupActions, searchValue);

    // Only include script actions themselves if we have search, including fallback
    const filteredScripts = searchValue
      ? getFilteredScriptActions(sortedScriptActions, searchValue, true)
      : [];

    // Only show data sources if there is a search query
    const filteredDataSources = searchValue
      ? filterActions(sortedDataSourceActions, searchValue, { preserveOrder: true })
      : [];
    const filteredComparisons = searchValue ? filterActions(comparisonActions, searchValue) : [];

    // Enter runs the first action. A command that somebody typed the name of comes before a new
    // script with that name.
    const isNewScript = filteredScripts[0]?.id === CREATE_NAMED_SCRIPT_ID;
    const hasOtherActions = [
      filteredQuickActions,
      filteredNavigateActions,
      filteredHelpActions,
      filteredDataSources,
      filteredComparisons,
    ].some((actions) => actions.length > 0);
    const scriptsGroup =
      filteredScripts.length > 0 && renderActionsGroup(filteredScripts, SCRIPT_GROUP_DISPLAY_NAME);

    return (
      <>
        {searchValue && (
          <>
            {!(isNewScript && hasOtherActions) && scriptsGroup}
            {filteredComparisons.length > 0 &&
              renderActionsGroup(filteredComparisons, COMPARISON_GROUP_DISPLAY_NAME)}
            {filteredDataSources.length > 0 &&
              renderActionsGroup(filteredDataSources, DATA_SOURCE_GROUP_DISPLAY_NAME)}
          </>
        )}
        {filteredQuickActions.length > 0 &&
          renderActionsGroup(filteredQuickActions, 'Quick Actions')}
        {filteredNavigateActions.length > 0 &&
          renderActionsGroup(filteredNavigateActions, 'Navigate')}
        {filteredHelpActions.length > 0 && renderActionsGroup(filteredHelpActions, 'Help')}
        {isNewScript && hasOtherActions && scriptsGroup}
      </>
    );
  };
  const renderDataSourcesView = () => {
    const filteredActions = filterActions(dataSourceGroupActions, searchValue);
    const filteredDataSources = filterActions(sortedDataSourceActions, searchValue, {
      preserveOrder: true,
    });
    // Can't be empty but ok...
    return (
      <>
        {filteredActions.length > 0 && renderActionsGroup(filteredActions, 'Data Sources')}
        {filteredDataSources.length > 0 &&
          renderActionsGroup(filteredDataSources, 'Recent Data Sources')}
      </>
    );
  };

  const renderScriptsView = () => {
    const filteredActions = filterActions(scriptGroupActions, searchValue);
    const filteredScripts = filterActions(sortedScriptActions, searchValue);
    const filteredComparisons = filterActions(comparisonActions, searchValue);

    // Can't be empty but ok...
    return (
      <>
        {filteredActions.length > 0 &&
          renderActionsGroup(filteredActions, SCRIPT_GROUP_DISPLAY_NAME)}
        {filteredScripts.length > 0 && renderActionsGroup(filteredScripts, 'Recent Queries')}
        {filteredComparisons.length > 0 &&
          renderActionsGroup(filteredComparisons, COMPARISON_GROUP_DISPLAY_NAME)}
      </>
    );
  };

  const getCurrentView = () => {
    // Help actions only
    if (searchValue.endsWith(SEARCH_SUFFIXES.mode)) {
      return renderActionsGroup(searchModeActions, 'Modes');
    }

    // Data source actions only (doesn't include group actions)
    if (searchValue.startsWith(SEARCH_PREFIXES.dataSource)) {
      const filteredDataSources = filterActions(sortedDataSourceActions, searchValue, {
        preserveOrder: true,
      });
      return renderActionsGroup(filteredDataSources, DATA_SOURCE_GROUP_DISPLAY_NAME);
    }

    // Script actions only (doesn't include group actions)
    if (searchValue.startsWith(SEARCH_PREFIXES.script)) {
      const filteredScripts = getFilteredScriptActions(sortedScriptActions, searchValue, true);
      return renderActionsGroup(filteredScripts, SCRIPT_GROUP_DISPLAY_NAME);
    }

    // Full blow "view" (subpage), similar to above but with group actions
    switch (spotlightView) {
      case 'dataSources':
        return renderDataSourcesView();
      case 'scripts':
        return renderScriptsView();
      default:
        return renderHomeView();
    }
  };

  useEffect(() => {
    searchInputRef.current?.focus();
    setSearchValue('');
  }, [spotlightView]);

  const handleSpotlightKeyPress = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') {
      return;
    }
    if (spotlightView === 'home') {
      return resetSpotlight();
    }

    if (['scripts', 'dataSources'].includes(spotlightView)) {
      return setSpotlightView('home');
    }
  };

  return (
    <>
      <Spotlight.Root
        closeOnActionTrigger={false}
        onSpotlightOpen={() => setTabIdBefore(useAppStore.getState().activeTabId)}
        onSpotlightClose={resetSpotlight}
        returnFocus={activeTabId === tabIdBefore}
        onQueryChange={setSearchValue}
        query={searchValue}
        size={460}
        top={10}
        closeOnEscape={false}
      >
        <SpotlightBreadcrumbs currentView={spotlightView} onNavigate={setSpotlightView} />
        <Spotlight.Search
          data-testid={setDataTestId('spotlight-search')}
          ref={searchInputRef}
          value={searchValue}
          onKeyDown={handleSpotlightKeyPress}
          placeholder={getSpotlightSearchPlaceholder(spotlightView)}
          size="19"
          classNames={{
            input:
              'text-sm leading-none px-4 placeholder-textTertiary-light dark:placeholder-textTertiary-dark',
            wrapper: 'mb-2',
          }}
        />
        <Spotlight.ActionsList data-testid={setDataTestId('spotlight-menu')}>
          {spotlightView === 'home' && !searchValue.endsWith(SEARCH_SUFFIXES.mode) && (
            <Group gap={4} c="text-secondary" className="px-4 text-sm mb-4">
              Type{' '}
              <Text
                bg="background-secondary"
                className="p-0.5 px-2 rounded-full"
                c="text-secondary"
              >
                ?
              </Text>{' '}
              for help and tips
            </Group>
          )}
          <div className="px-4 flex flex-col gap-2">{getCurrentView()}</div>
          <div className="h-4"></div>
        </Spotlight.ActionsList>
      </Spotlight.Root>
    </>
  );
};
