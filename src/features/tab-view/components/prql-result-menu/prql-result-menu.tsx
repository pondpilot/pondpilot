import type { TableContextMenuTarget } from '@components/table/model';
import { Menu } from '@mantine/core';
import type { DBColumn } from '@models/db';
import {
  IconArrowNarrowDown,
  IconArrowNarrowUp,
  IconColumnRemove,
  IconColumns1,
  IconCopy,
  IconEqual,
  IconEqualNot,
  IconMathEqualGreater,
  IconMathEqualLower,
  IconSum,
  IconTallymarks,
} from '@tabler/icons-react';
import { copyToClipboard } from '@utils/clipboard';
import { isNumberType, stringifyTypedValue } from '@utils/db';
import { canWritePrqlName } from '@utils/prql/names';
import { PrqlColumnRef, PrqlOperator, PrqlStepRequest, toPrqlLiteral } from '@utils/prql/steps';
import { setDataTestId } from '@utils/test-id';
import { ComponentType } from 'react';

interface PrqlResultMenuProps {
  target: TableContextMenuTarget | null;
  schema: DBColumn[];
  onClose: () => void;
  onAddStep: (request: PrqlStepRequest) => void;
}

const MAX_LABEL_LENGTH = 28;

const shorten = (text: string) =>
  text.length > MAX_LABEL_LENGTH ? `${text.slice(0, MAX_LABEL_LENGTH - 1)}…` : text;

const toRef = (column: DBColumn, schema: DBColumn[]): PrqlColumnRef => ({
  name: column.name,
  occurrence: schema.filter(
    ({ name, columnIndex }) => name === column.name && columnIndex < column.columnIndex,
  ).length,
});

type Item = {
  label: string;
  icon: ComponentType<{ size: number; stroke: number }>;
  request: PrqlStepRequest;
};

function getValueItems(target: TableContextMenuTarget, column: PrqlColumnRef): Item[] {
  if (!target.cell) return [];
  const { sqlType } = target.column;
  const { value } = target.cell;
  const filter = (operator: PrqlOperator, literal: string): PrqlStepRequest => ({
    type: 'filter',
    column,
    operator,
    literal,
  });

  if (value === null || value === undefined) {
    return [
      { label: 'Keep only empty values', icon: IconEqual, request: filter('==', 'null') },
      { label: 'Remove empty values', icon: IconEqualNot, request: filter('!=', 'null') },
    ];
  }

  const literal = toPrqlLiteral(sqlType, value);
  if (literal === null) return [];
  const { formattedValue } = stringifyTypedValue({ type: sqlType, value });
  const text = shorten(sqlType === 'string' ? `"${formattedValue}"` : formattedValue);

  // The table shows milliseconds, but DuckDB stores more, so equal never matches.
  if (sqlType === 'timestamp') {
    return [
      { label: `Keep from ${text} on`, icon: IconMathEqualGreater, request: filter('>=', literal) },
      { label: `Keep before ${text}`, icon: IconMathEqualLower, request: filter('<', literal) },
    ];
  }

  const items: Item[] = [
    { label: `Keep only ${text}`, icon: IconEqual, request: filter('==', literal) },
    { label: `Remove ${text}`, icon: IconEqualNot, request: filter('!=', literal) },
  ];
  if (isNumberType(sqlType)) {
    items.push(
      {
        label: `Keep ${text} and more`,
        icon: IconMathEqualGreater,
        request: filter('>=', literal),
      },
      { label: `Keep ${text} and less`, icon: IconMathEqualLower, request: filter('<=', literal) },
    );
  } else if (sqlType === 'date') {
    items.push(
      { label: `Keep from ${text} on`, icon: IconMathEqualGreater, request: filter('>=', literal) },
      { label: `Keep up to ${text}`, icon: IconMathEqualLower, request: filter('<=', literal) },
    );
  }
  return items;
}

function getColumnItems(target: TableContextMenuTarget, schema: DBColumn[]): Item[] {
  const columns = target.selectedColumns.some(({ id }) => id === target.column.id)
    ? target.selectedColumns
    : [target.column];
  const refs = columns.map((column) => toRef(column, schema));
  const isSingle = columns.length === 1;
  const chosen = new Set(columns.map(({ id }) => id));
  const remaining = schema.filter(({ id }) => !chosen.has(id));

  const items: Item[] = [];
  if (isSingle) {
    items.push(
      {
        label: 'Sort ascending',
        icon: IconArrowNarrowUp,
        request: { type: 'sort', column: refs[0], descending: false },
      },
      {
        label: 'Sort descending',
        icon: IconArrowNarrowDown,
        request: { type: 'sort', column: refs[0], descending: true },
      },
    );
  }
  items.push({
    label: isSingle ? 'Count rows per value' : 'Count rows per combination',
    icon: IconTallymarks,
    request: { type: 'count', columns: refs },
  });
  if (isSingle && isNumberType(target.column.sqlType)) {
    items.push({
      label: 'Summarize',
      icon: IconSum,
      request: { type: 'summarize', column: refs[0] },
    });
  }
  if (remaining.length > 0) {
    items.push(
      {
        label: isSingle ? 'Keep only this column' : `Keep only these ${columns.length} columns`,
        icon: IconColumns1,
        request: { type: 'select', columns: refs },
      },
      {
        label: isSingle ? 'Remove column' : `Remove ${columns.length} columns`,
        icon: IconColumnRemove,
        request: {
          type: 'exclude',
          columns: refs,
          remaining: remaining.map((column) => toRef(column, schema)),
        },
      },
    );
  }
  return items;
}

const canWrite = ({ request }: Item): boolean =>
  ('column' in request
    ? [request.column]
    : [...request.columns, ...(request.type === 'exclude' ? request.remaining : [])]
  ).every(({ name }) => canWritePrqlName(name));

/** What can be done with a value or a column of the result, as a step of the query. */
export const PrqlResultMenu = ({ target, schema, onClose, onAddStep }: PrqlResultMenuProps) => {
  const renderItems = (items: Item[]) =>
    items.map(({ label, icon: Icon, request }) => (
      <Menu.Item
        key={label}
        leftSection={<Icon size={16} stroke={1.6} />}
        onClick={() => onAddStep(request)}
      >
        {label}
      </Menu.Item>
    ));

  const valueItems = target
    ? getValueItems(target, toRef(target.column, schema)).filter(canWrite)
    : [];
  const columnItems = target ? getColumnItems(target, schema).filter(canWrite) : [];

  return (
    <Menu
      // A new position needs a new menu, as the target does not move by itself.
      key={target ? `${target.x}-${target.y}` : 'closed'}
      opened={target !== null}
      onClose={onClose}
      position="bottom-start"
      offset={2}
      shadow="md"
      width={260}
      withinPortal
    >
      <Menu.Target>
        <div
          aria-hidden
          style={{
            position: 'fixed',
            left: target?.x ?? 0,
            top: target?.y ?? 0,
            width: 1,
            height: 1,
          }}
        />
      </Menu.Target>
      {target && (
        <Menu.Dropdown data-testid={setDataTestId('prql-result-menu')}>
          {renderItems(valueItems)}
          {valueItems.length > 0 && <Menu.Divider />}
          <Menu.Label>{shorten(target.column.name)}</Menu.Label>
          {renderItems(columnItems)}
          {columnItems.length > 0 && <Menu.Divider />}
          <Menu.Item
            leftSection={<IconCopy size={16} stroke={1.6} />}
            onClick={() =>
              copyToClipboard(
                target.cell
                  ? stringifyTypedValue({ type: target.column.sqlType, value: target.cell.value })
                      .formattedValue
                  : target.column.name,
                { showNotification: true },
              )
            }
          >
            {target.cell ? 'Copy value' : 'Copy name'}
          </Menu.Item>
        </Menu.Dropdown>
      )}
    </Menu>
  );
};
