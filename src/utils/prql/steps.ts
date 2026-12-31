import type { NormalizedSQLType } from '@models/db';

import { getExcludedColumns } from './fixes';
import { quotePrqlColumn, quotePrqlName } from './names';
import { hasPrqlComments, PrqlStepPosition } from './pipeline';

/** A column of a result. After a join, several can have the same name. */
export type PrqlColumnRef = {
  name: string;
  /** How many columns with the same name are in front of it. */
  occurrence: number;
};

export type PrqlOperator = '==' | '!=' | '>=' | '<=' | '<';

/** What somebody chose in the menu of a cell or a column. */
export type PrqlStepRequest =
  | {
      type: 'filter';
      column: PrqlColumnRef;
      operator: PrqlOperator;
      literal: string;
      /** `!=` is never true for null, but removing a value should not remove those. */
      keepsNull?: boolean;
    }
  | { type: 'sort'; column: PrqlColumnRef; descending: boolean }
  | { type: 'exclude'; columns: PrqlColumnRef[]; remaining: PrqlColumnRef[] }
  | { type: 'select'; columns: PrqlColumnRef[] }
  | { type: 'count'; columns: PrqlColumnRef[] }
  | { type: 'summarize'; column: PrqlColumnRef };

export type PrqlEdit = {
  edits: { start: number; end: number; text: string }[];
  /** Where the step ends that shows the result, after the edits. */
  cursor: number;
};

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

function toDateParts(date: Date): { day: string; time: string } {
  const milliseconds = date.getUTCMilliseconds();
  return {
    day: `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`,
    time: `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}${
      milliseconds ? `.${pad(milliseconds, 3)}` : ''
    }`,
  };
}

const MAX_INTEGER = 9223372036854775807n;

/** The value as PRQL writes it, or null if it has no literal for it. */
export function toPrqlLiteral(type: NormalizedSQLType, value: unknown): string | null {
  if (value === null || value === undefined) return 'null';

  switch (type) {
    case 'string': {
      if (typeof value !== 'string') return null;
      // Other control characters have no escape that DuckDB would get back.
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) return null;
      // prqlc 0.13 only escapes a quote on its own. Behind another quote or a
      // backslash it would end the text for DuckDB, and the rest would be SQL.
      if (/['\\]'/.test(value)) return null;
      const escaped = value
        .replaceAll('\\', '\\\\')
        .replaceAll('"', '\\"')
        .replaceAll('\n', '\\n')
        .replaceAll('\r', '\\r')
        .replaceAll('\t', '\\t');
      return `"${escaped}"`;
    }
    case 'boolean':
      return typeof value === 'boolean' ? String(value) : null;
    case 'integer':
    case 'bigint': {
      if (typeof value !== 'number' && typeof value !== 'bigint') return null;
      if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
      const number = BigInt(value);
      return number <= MAX_INTEGER && number >= -MAX_INTEGER ? String(number) : `s"${number}"`;
    }
    case 'float':
    case 'decimal': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      const text = String(value);
      return /e/.test(text) ? `s"${text}"` : text;
    }
    case 'date':
    case 'timestamp': {
      const date = value instanceof Date ? value : new Date(Number(value));
      // Dates outside of this range have no literal in PRQL.
      if (Number.isNaN(date.getTime())) return null;
      if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
      const { day, time } = toDateParts(date);
      return type === 'date' ? `@${day}` : `@${day}T${time}`;
    }
    default:
      return null;
  }
}

/** Every way to write the columns, the most likely first. */
export type PrqlNameChoice = (column: PrqlColumnRef) => string;

const toList = (columns: PrqlColumnRef[], write: PrqlNameChoice) => columns.map(write).join(', ');

function findFreeName(wanted: string, taken: PrqlColumnRef[]): string {
  const names = new Set(taken.map(({ name }) => name.toLowerCase()));
  let name = wanted;
  for (let index = 2; names.has(name.toLowerCase()); index += 1) name = `${wanted}_${index}`;
  return name;
}

function writeStep(request: PrqlStepRequest, write: PrqlNameChoice): string {
  switch (request.type) {
    case 'filter': {
      const column = write(request.column);
      return `filter ${column} ${request.operator} ${request.literal}${
        request.keepsNull ? ` || ${column} == null` : ''
      }`;
    }
    case 'sort':
      return `sort {${request.descending ? '-' : ''}${write(request.column)}}`;
    case 'exclude':
      return `select !{${toList(request.columns, write)}}`;
    case 'select': {
      // Without a name of its own, the first of two equal ones becomes `_expr_0`.
      const taken: PrqlColumnRef[] = [];
      const columns = request.columns.map((column) => {
        const name = findFreeName(column.name, taken);
        taken.push({ name, occurrence: 0 });
        return name === column.name ? write(column) : `${quotePrqlName(name)} = ${write(column)}`;
      });
      return `select {${columns.join(', ')}}`;
    }
    case 'count': {
      const name = findFreeName('rows', request.columns);
      return `group {${toList(request.columns, write)}} (\n  aggregate {${name} = count this}\n)\nsort {-${name}}`;
    }
    case 'summarize': {
      const column = write(request.column);
      const quote = column.includes('"') ? '"""' : '"';
      // A result would take the place of a column with the same name.
      const nameOf = (name: string) =>
        request.column.name.toLowerCase() === name ? `${name}_2` : name;
      return [
        'aggregate {',
        `  ${nameOf('rows')} = count this,`,
        // The name can have a quote of its own.
        `  ${nameOf('filled')} = s${quote}count({${column.replaceAll('\\', '\\\\')}})${quote},`,
        `  ${nameOf('minimum')} = min ${column},`,
        `  ${nameOf('average')} = average ${column},`,
        `  ${nameOf('maximum')} = max ${column},`,
        `  total = sum ${column},`,
        '}',
      ].join('\n');
    }
    default:
      return request satisfies never;
  }
}

/** Puts text behind a step, in the way that the query is written. */
function insertAfter(source: string, position: PrqlStepPosition, text: string): PrqlEdit {
  const step = position.pipeline.steps[position.index];
  const lineStart = source.lastIndexOf('\n', step.start - 1) + 1;
  const lineEnd =
    source.indexOf('\n', step.end) < 0 ? source.length : source.indexOf('\n', step.end);
  const rest = source.slice(step.end, lineEnd);

  // `from a | take 5`: more steps, or the bracket of a `let`, follow in the line.
  if (/^\s*[|)]/.test(rest)) {
    const piped = ` | ${text.replace(/\n(?=sort )/, ' | ').replace(/\s*\n\s*/g, ' ')}`;
    return {
      edits: [{ start: step.end, end: step.end, text: piped }],
      cursor: step.end + piped.length,
    };
  }

  // The semicolon behind a query stays behind it.
  const isLastInLine = !/^\s*;/.test(rest);
  const indent = /^[^\S\n]*/.exec(source.slice(lineStart))![0];
  // Behind a comment at the end of the line, which belongs to the step.
  const at = isLastInLine ? lineEnd : step.end;
  const inserted = `\n${text}`.replaceAll('\n', `\n${indent}`);
  return { edits: [{ start: at, end: at, text: inserted }], cursor: at + inserted.length };
}

/**
 * Adds a step behind the one at `position`. Goes into an existing step where a
 * new one would only repeat or, for exclusions, break it.
 */
export function addPrqlStep(
  source: string,
  position: PrqlStepPosition,
  request: PrqlStepRequest,
  write: PrqlNameChoice = ({ name }) => quotePrqlColumn(name),
): PrqlEdit {
  const { steps } = position.pipeline;
  const last = steps[position.index];
  const replace = (step: typeof last, text: string): PrqlEdit => ({
    edits: [{ start: step.start, end: step.end, text }],
    cursor: last.end + (text.length - (step.end - step.start)),
  });

  const hasComment = ({ start, end }: typeof last) => hasPrqlComments(source.slice(start, end));

  if (request.type === 'sort' && last.name === 'sort' && !hasComment(last)) {
    return replace(last, writeStep(request, write));
  }

  if (request.type === 'exclude') {
    // prqlc 0.13 forgets an earlier exclusion, see `findPrqlWarnings`.
    for (let index = position.index; index >= 0; index -= 1) {
      const step = steps[index];
      const excluded = getExcludedColumns(source.slice(step.start, step.end));
      if (excluded) {
        const between = steps.slice(index + 1, position.index + 1);
        // A step in between may change the columns, or still use this one.
        const isInTheWay = between.some(({ name, start, end }) => {
          const text = source.slice(start, end).toLowerCase();
          return (
            !['filter', 'sort', 'take'].includes(name) ||
            request.columns.some((column) => text.includes(column.name.toLowerCase()))
          );
        });
        if (isInTheWay || hasComment(step)) {
          return insertAfter(
            source,
            position,
            writeStep({ type: 'select', columns: request.remaining }, write),
          );
        }
        const all = [...excluded, ...request.columns.map(write)];
        return replace(step, `select !{${all.join(', ')}}`);
      }
      if (['select', 'aggregate', 'group'].includes(step.name)) break;
    }
  }

  return insertAfter(source, position, writeStep(request, write));
}

export const applyEdits = (source: string, { edits }: Pick<PrqlEdit, 'edits'>): string =>
  [...edits]
    .sort((left, right) => right.start - left.start)
    .reduce(
      (text, { start, end, text: part }) => text.slice(0, start) + part + text.slice(end),
      source,
    );

/**
 * How the names could be written, the most likely way first. After a join, PRQL
 * wants to know the table, but which one has the column only the database knows.
 */
export function getNameChoices(
  aliases: string[],
  columnsByAlias: Map<string, string[]>,
): PrqlNameChoice[] {
  const plain: PrqlNameChoice = ({ name }) => quotePrqlColumn(name);
  if (aliases.length < 2) return [plain];

  const known: PrqlNameChoice = ({ name, occurrence }) => {
    const owners = aliases.filter((alias) => columnsByAlias.get(alias)?.includes(name));
    const owner = owners[occurrence] ?? owners[0];
    return owner ? `${owner}.${quotePrqlName(name)}` : quotePrqlColumn(name);
  };
  return [
    known,
    plain,
    ...aliases.map(
      (alias): PrqlNameChoice =>
        ({ name }) =>
          `${alias}.${quotePrqlName(name)}`,
    ),
  ];
}
