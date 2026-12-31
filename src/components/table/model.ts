import { IconType } from '@components/named-icon';
import { NormalizedSQLType, DataRow, ColumnSortSpec, DBColumn } from '@models/db';
import { Cell, Header, Row } from '@tanstack/react-table';
import { ReactNode, CSSProperties } from 'react';

export type ColumnHeaderRendererParams = {
  header: Header<DataRow, unknown>;
  isSelected: boolean;
  sort: ColumnSortSpec | null;
  onSort?: (columnId: string) => void;
  iconType: IconType;
  isIndex: boolean;
  isNumber: boolean;
  defaultNode: ReactNode;
};

export type ColumnCellRendererParams = {
  cell: Cell<DataRow, unknown>;
  formattedValue: string;
  isCellSelected: boolean;
  isColumnSelected: boolean;
  defaultNode: ReactNode;
};

export type ColumnMeta = {
  type: NormalizedSQLType;
  name: string;
  sortColumnName?: string;
  headerRenderer?: (params: ColumnHeaderRendererParams) => ReactNode;
  cellRenderer?: (params: ColumnCellRendererParams) => ReactNode;
};
export type TableMeta = { rowOffset: number };

export type GetRowClassName<TData = any> = (
  row: Row<TData>,
  rowIndex: number,
) => string | string[] | { className?: string | string[]; style?: CSSProperties } | undefined;

export type TableContextMenuTarget = {
  x: number;
  y: number;
  column: DBColumn;
  /** Columns that the user selected, in the order of the table. */
  selectedColumns: DBColumn[];
  /** Absent for a column header. */
  cell?: { value: unknown };
};
