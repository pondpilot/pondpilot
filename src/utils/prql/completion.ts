import type { SchemaMetadata, SchemaTable } from '@pondpilot/flowscope-core';

import { findPrqlStep, getPrqlUpToStep, PrqlStep } from './pipeline';

export type PrqlCompletionKind = 'transform' | 'function' | 'table' | 'column';

export type PrqlCompletion = {
  label: string;
  kind: PrqlCompletionKind;
  insertText: string;
  detail?: string;
};

export type PrqlColumn = { name: string; type?: string };

const TRANSFORMS: [name: string, detail: string][] = [
  ['from', 'Start with a table'],
  ['select', 'Keep these columns'],
  ['derive', 'Add columns'],
  ['filter', 'Keep matching rows'],
  ['sort', 'Order rows, -column for descending'],
  ['take', 'Keep the first rows or a range'],
  ['group', 'Run steps for each group'],
  ['aggregate', 'Summarize into one row'],
  ['join', 'Add columns of another table'],
  ['window', 'Run steps over a moving window'],
  ['append', 'Add rows of another table'],
  ['loop', 'Repeat steps on their own result'],
];

// All of these compile for DuckDB. PRQL also has `remove` and `intersect`, but
// not for DuckDB unless every column is listed.
const FUNCTIONS = [
  ...['sum', 'average', 'count', 'count_distinct', 'min', 'max', 'stddev', 'any'],
  ...['concat_array', 'lag', 'lead', 'first', 'last', 'rank', 'rank_dense', 'row_number'],
  ...['as', 'in', 'case', 'this', 'that', 'null', 'true', 'false'],
  ...['math.abs', 'math.floor', 'math.ceil', 'math.round', 'math.sqrt', 'math.pow', 'math.ln'],
  ...['math.log10', 'math.exp', 'text.lower', 'text.upper', 'text.trim', 'text.ltrim'],
  ...['text.rtrim', 'text.length', 'text.extract', 'text.replace', 'text.starts_with'],
  ...['text.contains', 'text.ends_with', 'date.to_text', 'date.trunc'],
];

const TABLE_STEPS = new Set(['from', 'join', 'append']);
/** After these, a query has new columns and no longer those of its tables. */
const RESHAPING_STEPS = new Set(['select', 'aggregate', 'group']);

const isPlainName = (name: string) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name);

export const quotePrqlName = (name: string): string =>
  isPlainName(name) ? name : `\`${name.replaceAll('`', '')}\``;

const NAME = '(?:[\\p{L}_][\\p{L}\\p{N}_]*|`[^`\\n]*`)';
const RELATION = new RegExp(
  `^(?:from|join)\\s+(?:side:\\w+\\s+)?(?:(${NAME})\\s*=\\s*)?(${NAME}(?:\\.${NAME})*)`,
  'u',
);

export type PrqlRelation = { alias: string; source: string };

function readRelation(text: string): PrqlRelation | null {
  const match = RELATION.exec(text);
  if (!match) return null;
  const lastPart = match[2].match(new RegExp(`${NAME}$`, 'u'))![0];
  return { alias: match[1] ?? lastPart, source: match[2] };
}

export type PrqlCompletionContext = {
  /** The cursor is at the first word of a step. */
  atStepStart: boolean;
  /** The step at the cursor takes the name of a table here. */
  wantsTable: boolean;
  /** The alias in front of the cursor, as in `c.` */
  qualifier: string | null;
  /** The query before this step. Its result has the columns to offer. */
  previousSteps: string | null;
  /** Tables whose columns need a prefix, because the query joins them. */
  relations: PrqlRelation[];
  /** Names that `let` defines. */
  variables: string[];
};

export function getPrqlCompletionContext(source: string, offset: number): PrqlCompletionContext {
  const variables = Array.from(source.matchAll(/^let\s+([\p{L}_][\p{L}\p{N}_]*)/gmu), (m) => m[1]);
  const position = findPrqlStep(source, offset);
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const beforeCursor = source.slice(lineStart, offset);
  const qualifier = new RegExp(`(${NAME})\\.(?:[\\p{L}\\p{N}_]*)$`, 'u').exec(beforeCursor)?.[1];

  const context: PrqlCompletionContext = {
    atStepStart: /(?:^|[|(])\s*[\p{L}_]*$/u.test(beforeCursor),
    wantsTable: false,
    qualifier: qualifier ?? null,
    previousSteps: null,
    relations: [],
    variables,
  };
  if (!position) return context;

  const { pipeline } = position;
  const step = pipeline.steps[position.index];
  const text = (part: PrqlStep) => source.slice(part.start, part.end);

  // An empty line after a step belongs to the next one.
  const inStep = offset <= step.end || !source.slice(step.end, offset).includes('\n');
  const previousCount = position.index + (inStep ? 0 : 1);

  if (inStep && TABLE_STEPS.has(step.name)) {
    const typed = source.slice(step.start, offset);
    context.wantsTable =
      !typed.includes('(') &&
      new RegExp(`^\\w+\\s+(?:side:\\w+\\s+)?(?:${NAME}\\s*=\\s*)?[^\\s=]*$`, 'u').test(typed);
    if (context.wantsTable) context.atStepStart = false;
  }

  const previous = pipeline.steps.slice(0, previousCount);
  if (previous.length > 0) {
    context.previousSteps = getPrqlUpToStep(source, { pipeline, index: previousCount - 1 });
  }

  // `join` itself can already use the table that it adds.
  const visible = inStep && step.name === 'join' ? [...previous, step] : previous;
  for (const part of visible) {
    if (RESHAPING_STEPS.has(part.name)) context.relations = [];
    if (part.name === 'from' || part.name === 'join') {
      const relation = readRelation(text(part));
      if (relation) context.relations.push(relation);
    }
  }
  return context;
}

const samePart = (left: string | null | undefined, right: string | null | undefined) =>
  left?.toLowerCase() === right?.toLowerCase();

function isInDefaultSchema(table: SchemaTable, schema: SchemaMetadata): boolean {
  return (
    samePart(table.catalog, schema.defaultCatalog) && samePart(table.schema, schema.defaultSchema)
  );
}

function getTableName(table: SchemaTable, schema: SchemaMetadata): string {
  const parts = isInDefaultSchema(table, schema)
    ? [table.name]
    : [table.catalog, table.schema, table.name];
  return parts
    .filter((part): part is string => !!part)
    .map(quotePrqlName)
    .join('.');
}

/** Columns of a table that the schema knows, without asking the database. */
export function getRelationColumns(source: string, schema?: SchemaMetadata): PrqlColumn[] {
  const table = schema?.tables?.find((candidate) =>
    samePart(getTableName(candidate, schema), source),
  );
  return (table?.columns ?? []).map((column) => ({ name: column.name, type: column.dataType }));
}

export function getPrqlCompletions(
  context: PrqlCompletionContext,
  columns: PrqlColumn[],
  schema?: SchemaMetadata,
  /** Columns of tables that the schema does not know, by their name in the query. */
  otherColumns: Map<string, PrqlColumn[]> = new Map(),
): PrqlCompletion[] {
  const getColumns = (source: string) =>
    otherColumns.get(source) ?? getRelationColumns(source, schema);
  const toColumn = (column: PrqlColumn, prefix = ''): PrqlCompletion => ({
    label: `${prefix}${column.name}`,
    insertText: `${prefix}${quotePrqlName(column.name)}`,
    kind: 'column',
    detail: column.type,
  });

  if (context.wantsTable) {
    const variables = context.variables.map((name): PrqlCompletion => ({
      label: name,
      insertText: name,
      kind: 'table',
      detail: 'let',
    }));
    const tables = (schema?.tables ?? []).map((table): PrqlCompletion => {
      const name = getTableName(table, schema!);
      return { label: name.replaceAll('`', ''), insertText: name, kind: 'table' };
    });
    return [...variables, ...tables];
  }

  if (context.atStepStart) {
    return TRANSFORMS.map(([name, detail]) => ({
      label: name,
      insertText: name,
      kind: 'transform',
      detail,
    }));
  }

  if (context.qualifier) {
    const relation = context.relations.find(({ alias }) => alias === context.qualifier);
    if (relation) {
      return getColumns(relation.source).map((column) => toColumn(column));
    }
    const { qualifier } = context;
    if (qualifier !== 'this') {
      return FUNCTIONS.filter((name) => name.startsWith(`${qualifier}.`)).map((name) => {
        const label = name.slice(qualifier.length + 1);
        return { label, insertText: label, kind: 'function' };
      });
    }
  }

  // PRQL does not know which joined table has a column, so the name needs one.
  const joined = context.relations.length > 1;
  const known = new Set<string>();
  const qualified = joined
    ? context.relations.flatMap(({ alias, source }) =>
        getColumns(source).map((column) => {
          known.add(column.name);
          return toColumn(column, `${alias}.`);
        }),
      )
    : [];
  const unqualified = columns
    .filter((column) => !known.has(column.name))
    .map((column) => toColumn(column));

  const functions = FUNCTIONS.map((name): PrqlCompletion => ({
    label: name,
    insertText: name,
    kind: 'function',
  }));
  return [...unqualified, ...qualified, ...functions];
}
