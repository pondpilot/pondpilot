import type { SchemaMetadata, SchemaTable } from '@pondpilot/flowscope-core';

import { canWritePrqlName, isPrqlLibraryName, quotePrqlColumn, quotePrqlName } from './names';
import {
  findPrqlStep,
  getPrqlUpToStep,
  PRQL_OPAQUE_TEXT,
  PRQL_TRANSFORMS,
  PrqlStep,
  maskPrqlText,
} from './pipeline';
import { describePrqlEntry, PRQL_REFERENCE, PrqlReferenceEntry } from './reference';

export type PrqlCompletionKind = 'transform' | 'function' | 'table' | 'column';

export type PrqlCompletion = {
  label: string;
  kind: PrqlCompletionKind;
  insertText: string;
  /** With placeholders, if there is something to fill in. */
  snippet?: string;
  detail?: string;
  /** In Markdown. */
  documentation?: string;
};

export type PrqlColumn = { name: string; type?: string };

/* eslint-disable no-template-curly-in-string */
/** What a step looks like, with places to fill in. */
const SNIPPETS: Record<string, string> = {
  select: 'select {$0}',
  derive: 'derive {${1:name} = $0}',
  sort: 'sort {$0}',
  take: 'take ${0:10}',
  group: 'group {${1:column}} (\n\taggregate {${2:rows} = ${0:count this}}\n)',
  aggregate: 'aggregate {${1:rows} = ${0:count this}}',
  from: 'from $0',
  filter: 'filter $0',
  append: 'append $0',
  join: 'join $0',
};

/* eslint-enable no-template-curly-in-string */

/** Words that are no functions, so the reference does not have them. */
const WORDS = ['this', 'that', 'null', 'true', 'false'];

const TABLE_STEPS = new Set(['from', 'join', 'append']);
/** After these, a query has new columns and no longer those of its tables. */
const RESHAPING_STEPS = new Set(['select', 'aggregate', 'group']);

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

export type PrqlStringValue = {
  /** The column that is compared, as it is written. */
  column: string;
  /** Where the text behind the quote starts. */
  start: number;
};

export type PrqlCompletionContext = {
  /** The cursor is in a string that is compared with a column. */
  value: PrqlStringValue | null;
  /** The table of a join whose condition is at the cursor. */
  joinSource: string | null;
  /** The cursor is at the first word of a step. */
  atStepStart: boolean;
  /** The step at the cursor takes the name of a table here. */
  wantsTable: boolean;
  /** That table is for a join. */
  isJoin: boolean;
  /** The alias in front of the cursor, as in `c.` */
  qualifier: string | null;
  /** The query before this step. Its result has the columns to offer. */
  previousSteps: string | null;
  /** Tables whose columns need a prefix, because the query joins them. */
  relations: PrqlRelation[];
  /** Names that `let` defines. */
  variables: string[];
};

/** Whether the innermost open bracket holds values, as in `derive {`, and not steps. */
function isInList(typed: string): boolean {
  const { brackets } = readOpenParts(typed);
  const last = brackets.at(-1);
  if (!last) return false;
  if (last.text !== '(') return true;
  const masked = maskPrqlText(typed);
  // `(amount | ` goes on with a function, and then with steps, like any pipe.
  if (/(?<!\|)\|\s*[\p{L}_]*$/u.test(masked)) return false;
  // `group {a} (` has steps in its brackets, `filter (` a condition.
  let before = masked.slice(0, last.at);
  for (let shorter = ''; shorter !== before;) {
    shorter = before;
    before = before.replace(/\([^()[\]{}]*\)|\{[^()[\]{}]*\}|\[[^()[\]{}]*\]/g, ' ');
  }
  const step = before
    .split(/[|\n([{]/)
    .pop()!
    .trim();
  return !/^(?:group|window|loop)\b/.test(step);
}

export function getPrqlCompletionContext(source: string, offset: number): PrqlCompletionContext {
  // Those further down are not defined yet.
  const variables = Array.from(
    source.slice(0, offset).matchAll(/^let\s+([\p{L}_][\p{L}\p{N}_]*)/gmu),
    (match) => match[1],
  );
  const position = findPrqlStep(source, offset);
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const beforeCursor = source.slice(lineStart, offset);
  const qualifier = new RegExp(`(${NAME})\\.(?:[\\p{L}\\p{N}_]*)$`, 'u').exec(beforeCursor)?.[1];

  const compared = new RegExp(
    `(${NAME}(?:\\.${NAME})*)\\s*(?:==|!=)\\s*"((?:[^"\\\\]|\\\\.)*)$`,
    'u',
  ).exec(beforeCursor);

  const context: PrqlCompletionContext = {
    value: compared && { column: compared[1], start: offset - compared[2].length },
    joinSource: null,
    atStepStart: /(?:^|(?<!\|)\||\()\s*[\p{L}_]*$/u.test(beforeCursor),
    wantsTable: false,
    isJoin: false,
    qualifier: qualifier ?? null,
    previousSteps: null,
    relations: [],
    variables,
  };
  if (!position) return context;

  const { pipeline } = position;
  const step = pipeline.steps[position.index];
  if (context.atStepStart && step.start <= offset) {
    context.atStepStart = !isInList(source.slice(step.start, offset));
  }
  const text = (part: PrqlStep) => source.slice(part.start, part.end);

  // An empty line after a step belongs to the next one.
  const isOpen =
    step.start <= offset && readOpenParts(source.slice(step.start, offset)).brackets.length > 0;
  const inStep = offset <= step.end || isOpen || !source.slice(step.end, offset).includes('\n');
  const previousCount = position.index + (inStep ? 0 : 1);

  if (inStep && TABLE_STEPS.has(step.name)) {
    const typed = source.slice(step.start, offset);
    context.wantsTable =
      !typed.includes('(') &&
      new RegExp(`^\\w+\\s+(?:side:\\w+\\s+)?(?:${NAME}\\s*=\\s*)?[^\\s=]*$`, 'u').test(typed);
    if (context.wantsTable) {
      context.atStepStart = false;
      context.isJoin = step.name === 'join';
    }
  }

  if (inStep && step.name === 'join' && !context.wantsTable) {
    const typed = source.slice(step.start, offset);
    if (/\(\s*(?:==)?\s*[\p{L}\p{N}_`]*$/u.test(typed)) {
      context.joinSource = readRelation(text(step))?.source ?? null;
      context.atStepStart = false;
    }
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

/** What is still open at the end of the text: a string, or the brackets around the cursor. */
type OpenParts = { quote: string | null; brackets: { text: string; at: number }[] };

function readOpenParts(typed: string): OpenParts {
  const brackets: OpenParts['brackets'] = [];
  let quote: string | null = null;
  for (const match of typed.matchAll(OPEN_PART)) {
    const [part] = match;
    quote = null;
    if ('([{'.includes(part)) brackets.push({ text: part, at: match.index });
    else if (')]}'.includes(part)) brackets.pop();
    else {
      const mark = /["'`]/.exec(part)?.[0];
      const body = mark && part.slice(part.indexOf(mark) + 1);
      if (mark && !(body!.endsWith(mark) && !/(?<!\\)(?:\\\\)*\\.$/.test(body!))) quote = part;
    }
  }
  return { quote, brackets };
}
const OPEN_PART = new RegExp(`${PRQL_OPAQUE_TEXT.source}|[()[\\]{}]`, 'gu');

const EXPECTS_VALUE = /[-=<>+*/%|&!~?,:({[]$/;

/**
 * Whether something can follow at the cursor. After `filter a == 1 ` or `take 5 ` the step is
 * complete, and a list that opens by itself would only be in the way.
 */
export function expectsPrqlValue(source: string, offset: number): boolean {
  const position = findPrqlStep(source, offset);
  const step = position?.pipeline.steps[position.index];
  const start = step && step.start <= offset ? step.start : 0;
  const typed = source.slice(start, offset);
  // Directly behind a closed text or name. Only a name that was just opened wants an end.
  if (/["'`]$/.test(typed)) return readOpenParts(typed).quote?.endsWith('`') ?? false;

  const before = maskPrqlText(typed).trimEnd();
  if (!before || EXPECTS_VALUE.test(before)) return true;
  // The step itself, or a function that takes one more: `filter `, `math.round 2 `.
  const call = before
    .split(/[=<>+*/%|&!~?,:({[]/)
    .pop()!
    .trim();
  const [name, ...values] = call.split(/\s+/);
  if (name === 'take') return false;
  if (PRQL_TRANSFORMS.has(name)) return values.length === 0;
  const entry = PRQL_REFERENCE.get(name);
  return entry?.kind === 'function' && values.length < entry.signature.split(' ').length - 1;
}

const samePart = (left: string | null | undefined, right: string | null | undefined) =>
  left?.toLowerCase() === right?.toLowerCase();

function isInDefaultSchema(table: SchemaTable, schema: SchemaMetadata): boolean {
  return (
    samePart(table.catalog, schema.defaultCatalog) && samePart(table.schema, schema.defaultSchema)
  );
}

function getTableName(table: SchemaTable, schema: SchemaMetadata): string {
  // PRQL only takes `main.date` for a table, as `date` is a word of its own.
  const parts = isInDefaultSchema(table, schema)
    ? [isPrqlLibraryName(table.name) ? table.schema : undefined, table.name]
    : [table.catalog, table.schema, table.name];
  return parts
    .filter((part): part is string => !!part)
    .map(quotePrqlName)
    .join('.');
}

/** All tables, as a query has to write them. */
export const getTableNames = (schema?: SchemaMetadata): string[] =>
  (schema?.tables ?? []).map((table) => getTableName(table, schema!));

/** Columns of a table that the schema knows, without asking the database. */
export function getRelationColumns(source: string, schema?: SchemaMetadata): PrqlColumn[] {
  const table = schema?.tables?.find((candidate) =>
    samePart(getTableName(candidate, schema), source),
  );
  return (table?.columns ?? []).map((column) => ({ name: column.name, type: column.dataType }));
}

/** Columns that two tables share, the ones that look like keys first. */
export function getSharedColumns(left: PrqlColumn[], right: PrqlColumn[]): string[] {
  const names = new Set(right.map(({ name }) => name.toLowerCase()));
  const isKey = (name: string) => /(?:^|_)(?:id|key|code|uuid)$|[a-z]Id$/i.test(name);
  return left
    .map(({ name }) => name)
    .filter((name) => names.has(name.toLowerCase()))
    .sort((a, b) => Number(isKey(b)) - Number(isKey(a)));
}

/** `customer` for `customers`. */
const toSingular = (name: string) => name.replace(/ies$/, 'y').replace(/(?<!s)s$/, '');

/**
 * What two tables most likely have in common: a key of one that names the
 * other, or a shared column. Two columns `id` mean two different things.
 */
function getJoinCondition(
  relations: PrqlRelation[],
  left: PrqlColumn[],
  source: string,
  right: PrqlColumn[],
  getColumns: (source: string) => PrqlColumn[],
): string | null {
  const find = (columns: PrqlColumn[], name: string) =>
    columns.find((column) => column.name.toLowerCase() === name)?.name;
  const keyOf = (table: string) =>
    `${toSingular(table.split('.').at(-1)!.replaceAll('`', '').toLowerCase())}_id`;

  const id = find(right, 'id');
  const key = find(left, keyOf(source));
  if (id && key) return `this.${quotePrqlName(key)} == that.${quotePrqlName(id)}`;
  for (const relation of relations) {
    const ownId = find(getColumns(relation.source), 'id');
    const otherKey = find(right, keyOf(relation.source));
    if (ownId && otherKey) {
      return `${relation.alias}.${quotePrqlName(ownId)} == that.${quotePrqlName(otherKey)}`;
    }
  }
  const shared = getSharedColumns(left, right).find((name) => name.toLowerCase() !== 'id');
  return shared ? `==${quotePrqlName(shared)}` : null;
}

const entriesOf = (kind: PrqlReferenceEntry['kind']) =>
  [...PRQL_REFERENCE.values()].filter((entry) => entry.kind === kind);

const FUNCTION_COMPLETIONS: PrqlCompletion[] = [
  ...entriesOf('function').map((entry): PrqlCompletion => ({
    label: entry.name,
    insertText: entry.name,
    kind: 'function',
    detail: entry.signature,
    documentation: describePrqlEntry(entry),
  })),
  ...WORDS.map((word): PrqlCompletion => ({ label: word, insertText: word, kind: 'function' })),
];

const TRANSFORM_COMPLETIONS = entriesOf('transform').map((entry): PrqlCompletion => ({
  label: entry.name,
  insertText: entry.name,
  snippet: SNIPPETS[entry.name],
  kind: 'transform',
  detail: entry.description,
  documentation: describePrqlEntry(entry),
}));

export function getPrqlCompletions(
  context: PrqlCompletionContext,
  /** What the query has in front of this step. */
  allColumns: PrqlColumn[],
  schema?: SchemaMetadata,
  /** Columns of tables that the schema does not know, by their name in the query. */
  otherColumns: Map<string, PrqlColumn[]> = new Map(),
): PrqlCompletion[] {
  const writable = (list: PrqlColumn[]) => list.filter(({ name }) => canWritePrqlName(name));
  const columns = writable(allColumns);
  const getColumns = (source: string) =>
    writable(otherColumns.get(source) ?? getRelationColumns(source, schema));
  const toColumn = (column: PrqlColumn, prefix = ''): PrqlCompletion => ({
    label: `${prefix}${column.name}`,
    insertText: prefix ? `${prefix}${quotePrqlName(column.name)}` : quotePrqlColumn(column.name),
    kind: 'column',
    detail: column.type,
  });

  // Only the database knows the values.
  if (context.value) return [];

  if (context.wantsTable) {
    const variables = context.variables.map((name): PrqlCompletion => ({
      label: name,
      insertText: name,
      kind: 'table',
      detail: 'let',
    }));
    const known = (schema?.tables ?? []).filter((table) =>
      [table.catalog, table.schema, table.name].every((part) => canWritePrqlName(part ?? '')),
    );
    const tables = known.map((table) => {
      const name = getTableName(table, schema!);
      const tableColumns = (table.columns ?? []).map((column) => ({ name: column.name }));
      return { name, label: name.replaceAll('`', ''), tableColumns };
    });
    // A join needs a condition as well, and a shared column is most likely it.
    const used = new Set(context.relations.map(({ source }) => source));
    const joins = context.isJoin
      ? tables.flatMap(({ name, label, tableColumns }): PrqlCompletion[] => {
          const found = getJoinCondition(
            context.relations,
            columns,
            name,
            tableColumns,
            getColumns,
          );
          if (!found || used.has(name)) return [];
          const condition = `(${found})`;
          return [
            { label: `${label} ${condition}`, insertText: `${name} ${condition}`, kind: 'table' },
          ];
        })
      : [];
    return [
      ...joins,
      ...variables,
      ...tables.map(({ name, label, tableColumns }): PrqlCompletion => ({
        label,
        insertText: name,
        kind: 'table',
        detail: tableColumns
          .slice(0, 6)
          .map((column) => column.name)
          .join(', '),
      })),
    ];
  }

  if (context.joinSource) {
    return getSharedColumns(columns, getColumns(context.joinSource)).map(
      (name): PrqlCompletion => ({
        label: name,
        insertText: quotePrqlName(name),
        kind: 'column',
        detail: 'in both tables',
      }),
    );
  }

  if (context.atStepStart) return TRANSFORM_COMPLETIONS;

  if (context.qualifier) {
    const relation = context.relations.find(({ alias }) => alias === context.qualifier);
    if (relation) {
      return getColumns(relation.source).map((column) => ({
        ...toColumn(column),
        insertText: quotePrqlName(column.name),
      }));
    }
    const { qualifier } = context;
    if (qualifier !== 'this') {
      return FUNCTION_COMPLETIONS.filter(({ label }) => label.startsWith(`${qualifier}.`)).map(
        (item) => {
          const label = item.label.slice(qualifier.length + 1);
          return { ...item, label, insertText: label };
        },
      );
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

  return [...unqualified, ...qualified, ...FUNCTION_COMPLETIONS];
}
