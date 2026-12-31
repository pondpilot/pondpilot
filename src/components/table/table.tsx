import { ColumnMeta, GetRowClassName, TableContextMenuTarget } from '@components/table/model';
import { Text } from '@mantine/core';
import { useDidUpdate, useHotkeys } from '@mantine/hooks';
import { DataTableSlice } from '@models/data-adapter';
import { ColumnSortSpecList, DBColumn, DBTableOrViewSchema, DataRow } from '@models/db';
import {
  useReactTable,
  getCoreRowModel,
  ColumnDef,
  ColumnSizingState,
  OnChangeFn,
} from '@tanstack/react-table';
import { copyToClipboard } from '@utils/clipboard';
import { setDataTestId } from '@utils/test-id';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { MemoizedTableBody, TableBody } from './components/table-body';
import { TableHeadCell } from './components/thead-cell';
import { useNoResultsPosition, useTableSelection } from './hooks';
import { ColumnSizeCache, getTableColumns, getTableSizing, sanitizeColumnSizeCache } from './utils';

interface TableProps {
  dataSlice: DataTableSlice;
  dataSourceVersion: number;
  schema: DBTableOrViewSchema;
  sort: ColumnSortSpecList;
  visible: boolean;
  initialColumnSizes?: ColumnSizeCache;
  columns?: ColumnDef<DataRow, any>[];
  // Undefined means sorting is blocked
  onSort?: (columnId: string) => void;
  // Undefined means copying is blocked
  onSelectedColsCopy?: (cols: DBTableOrViewSchema) => void;
  onRowSelectChange: () => void;
  onCellSelectChange: () => void;
  onColumnSelectChange: (column: DBColumn | null) => void;
  onColumnResizeChange?: (columnSizes: ColumnSizeCache) => void;
  getRowClassName?: GetRowClassName<DataRow>;
  /** Replaces the menu of the browser on cells and column headers. */
  onContextMenu?: (target: TableContextMenuTarget) => void;
}

export const Table = memo(
  ({
    dataSlice,
    dataSourceVersion,
    schema,
    sort,
    visible,
    initialColumnSizes,
    columns,
    onSort,
    onSelectedColsCopy,
    onColumnSelectChange,
    onCellSelectChange,
    onRowSelectChange,
    onColumnResizeChange,
    getRowClassName,
    onContextMenu,
  }: TableProps) => {
    const hasRows = dataSlice.data.length > 0;

    const {
      handleCellSelect,
      clearSelection,
      selectedCell,
      selectedCols,
      selectedRows,
      onRowSelectionChange,
      handleCopySelectedRows,
      handleHeadCellClick,
    } = useTableSelection({
      onColumnSelectChange,
      schema,
      onRowSelectChange,
      onCellSelectChange,
    });

    const { containerRef, position } = useNoResultsPosition({
      hasRows,
      schema,
    });
    const [truncationLayoutVersion, setTruncationLayoutVersion] = useState(0);

    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      let animationFrame: number | null = null;
      let disposed = false;
      const scheduleTruncationMeasurement = () => {
        if (animationFrame !== null) return;
        animationFrame = window.requestAnimationFrame(() => {
          animationFrame = null;
          if (!disposed) setTruncationLayoutVersion((version) => version + 1);
        });
      };
      const resizeObserver = new ResizeObserver(scheduleTruncationMeasurement);

      resizeObserver.observe(container);
      scheduleTruncationMeasurement();
      void document.fonts.ready.then(scheduleTruncationMeasurement);

      return () => {
        disposed = true;
        if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
        resizeObserver.disconnect();
      };
    }, [containerRef]);

    const tableColumns = useMemo(() => {
      if (columns) {
        return columns;
      }
      return getTableColumns({
        schema,
        onRowSelectionChange,
      });
    }, [columns, schema, onRowSelectionChange]);

    const [controlledColumnSizing, setColumnSizing] = useState<ColumnSizingState>(() =>
      sanitizeColumnSizeCache(initialColumnSizes),
    );
    const columnSizingWasChanged = useRef(false);
    const handleColumnSizingChange = useCallback<OnChangeFn<ColumnSizingState>>((updater) => {
      columnSizingWasChanged.current = true;
      setColumnSizing(updater);
    }, []);

    const table = useReactTable({
      data: dataSlice.data,
      meta: { rowOffset: dataSlice.rowOffset },
      columns: tableColumns,
      columnResizeMode: 'onEnd',
      getCoreRowModel: getCoreRowModel(),
      onColumnSizingChange: handleColumnSizingChange,
      state: { columnSizing: controlledColumnSizing, rowSelection: selectedRows },
    });

    const { columnSizingInfo, columnSizing } = table.getState();
    const headers = table.getFlatHeaders();

    const { columnSizeVars, persistedColumnSizes } = useMemo(() => {
      const sizing = getTableSizing(headers);

      // Access resizing state so memo updates when the active resize target changes
      if (columnSizingInfo.isResizingColumn !== null) {
        // no-op
      }

      return sizing;
    }, [columnSizing, columnSizingInfo, headers]);

    // Notify parent of column size changes after render (not during)
    useEffect(() => {
      if (!columnSizingWasChanged.current) return;
      columnSizingWasChanged.current = false;
      onColumnResizeChange?.(persistedColumnSizes);
    }, [onColumnResizeChange, persistedColumnSizes]);

    useDidUpdate(() => {
      clearSelection();
    }, [dataSourceVersion]);

    useHotkeys([
      [
        'mod+C',
        (event) => {
          if (!visible) return;

          // Don't intercept copy if the event target or active element is in
          // a text-editable context (like Monaco editor or input fields).
          // This allows users to copy text from the query editor even when
          // a table cell is selected.
          const target = event.target as HTMLElement | null;
          const activeElement = document.activeElement as HTMLElement | null;

          // Check event target
          if (target) {
            const isTargetInMonaco = target.closest('.monaco-editor') !== null;
            const isTargetEditable =
              target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.isContentEditable;
            if (isTargetInMonaco || isTargetEditable) return;
          }

          // Also check active element (for cases where event target differs)
          if (activeElement) {
            const isActiveInMonaco = activeElement.closest('.monaco-editor') !== null;
            const isActiveEditable =
              activeElement.tagName === 'INPUT' ||
              activeElement.tagName === 'TEXTAREA' ||
              activeElement.isContentEditable;
            if (isActiveInMonaco || isActiveEditable) return;
          }

          // Only prevent default if we're actually handling the copy
          event.preventDefault();

          if (selectedCell.formattedValue) {
            copyToClipboard(selectedCell.formattedValue.formattedValue, {
              showNotification: true,
              notificationTitle: 'Selected cell copied to clipboard',
            });
          }
          if (Object.keys(selectedRows).length) {
            handleCopySelectedRows(table);
          }
          if (Object.keys(selectedCols).length && onSelectedColsCopy) {
            const selectedSchemaColumns = schema.filter((col) => selectedCols[col.id]);
            onSelectedColsCopy(selectedSchemaColumns);
          }
        },
        { preventDefault: false },
      ],
      ['Escape', clearSelection],
    ]);

    // One handler for the whole table, as a page has thousands of cells.
    const handleContextMenu = (event: React.MouseEvent) => {
      const element = (event.target as HTMLElement).closest<HTMLElement>('[data-column-id]');
      const column = schema.find(({ id }) => id === element?.dataset.columnId);
      if (!onContextMenu || !element || !column) return;

      event.preventDefault();
      const { rowIndex } = element.dataset;
      onContextMenu({
        x: event.clientX,
        y: event.clientY,
        column,
        selectedColumns: schema.filter(({ id }) => selectedCols[id]),
        cell: rowIndex ? { value: dataSlice.data[Number(rowIndex)]?.[column.id] } : undefined,
      });
    };

    return (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions
      <div
        onContextMenu={onContextMenu && handleContextMenu}
        style={{
          ...columnSizeVars,
          width: table.getTotalSize(),
        }}
        className="w-fit rounded-xl"
        data-testid={setDataTestId('data-table')}
        ref={containerRef}
      >
        {/* Header */}
        <div className="sticky top-0 z-10 bg-backgroundPrimary-light dark:bg-backgroundPrimary-dark">
          <div className="bg-backgroundTertiary-light dark:bg-backgroundTertiary-dark rounded-t-xl border-borderLight-light dark:border-borderLight-dark">
            {table.getHeaderGroups().map((headerGroup) => (
              <div key={headerGroup.id} className="flex">
                {headerGroup.headers.map((header, index) => {
                  const { deltaOffset } = table.getState().columnSizingInfo;
                  const resizingColumnId = table.getState().columnSizingInfo.isResizingColumn;
                  const columnMeta = header.column.columnDef.meta as ColumnMeta | undefined;
                  const columnName = columnMeta?.name ?? header.column.id;
                  const sortKey = columnMeta?.sortColumnName ?? columnName;
                  const appliedSort = sort.find((s) => s.column === sortKey) ?? null;

                  return (
                    <TableHeadCell
                      key={header.id}
                      header={header}
                      index={index}
                      totalHeaders={headerGroup.headers.length}
                      sort={appliedSort}
                      table={table}
                      onSort={onSort}
                      resizingColumnId={resizingColumnId}
                      deltaOffset={header.id === resizingColumnId ? deltaOffset : null}
                      onHeadCellClick={handleHeadCellClick}
                      isSelected={selectedCols[header.id]}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
        {/* Body */}
        {!hasRows && (
          <div className="w-full h-10 flex justify-start items-center text-textSecondary-light dark:text-textSecondary-dark border-b border-x border-borderLight-light dark:border-borderLight-dark rounded-b-xl relative">
            <div
              style={{
                position: 'absolute',
                left: position.left,
                transform: 'translateX(-50%)',
              }}
            >
              <Text c="text-secondary">No results</Text>
            </div>
          </div>
        )}
        {table.getState().columnSizingInfo.isResizingColumn ? (
          <MemoizedTableBody
            table={table}
            selectedCellId={selectedCell.cellId}
            selectedCols={selectedCols}
            layoutVersion={truncationLayoutVersion}
            onCellSelect={handleCellSelect}
            getRowClassName={getRowClassName}
          />
        ) : (
          <TableBody
            table={table}
            selectedCellId={selectedCell.cellId}
            selectedCols={selectedCols}
            layoutVersion={truncationLayoutVersion}
            onCellSelect={handleCellSelect}
            getRowClassName={getRowClassName}
          />
        )}
      </div>
    );
  },
);

Table.displayName = 'Table';
