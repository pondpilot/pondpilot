/**
 * Explains what is wrong with a query and offers corrections. Most mistakes in
 * PRQL are SQL habits, and the compiler reports them in terms of its own types.
 */
import type { PrqlError } from './compiler';
import { isPrqlLibraryName, quotePrqlColumn, quotePrqlName } from './names';
import { findPrqlStep, parsePrqlPipelines, PRQL_TRANSFORMS, PrqlStep } from './pipeline';

export type PrqlFix = {
  title: string;
  edits: { start: number; end: number; text: string }[];
};

export type PrqlProblem = {
  message: string;
  span: { start: number; end: number } | null;
  fixes: PrqlFix[];
  /** The query works, but does something else than it says. */
  isWarning?: boolean;
};

/** A string, a quoted name, or a comment, which no rule below may look into. */
const OPAQUE =
  /#[^\n]*|[a-z]?"""[\s\S]*?(?:"""|$)|[a-z]?"(?:\\.|[^"\\\n])*"?|[a-z]?'(?:\\.|[^'\\\n])*'?|`[^`\n]*`?/g;

/** The text with the same length, but nothing left in strings, names and comments. */
export const maskPrqlText = (text: string): string =>
  text.replace(OPAQUE, (part) => part.replace(/[^\n]/g, part[0] === '#' ? ' ' : 'x'));

export function editDistance(left: string, right: string): number {
  // Swapped neighbors count as one mistake, as in `fliter`.
  const rows = Array.from({ length: left.length + 1 }, (_, i) => [
    i,
    ...Array<number>(right.length).fill(0),
  ]);
  for (let j = 0; j <= right.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      const same = left[i - 1] === right[j - 1];
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (same ? 0 : 1),
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[left.length][right.length];
}

export function findSimilar(name: string, candidates: Iterable<string>): string | null {
  const wanted = name.toLowerCase();
  let best: string | null = null;
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of candidates) {
    const distance = editDistance(wanted, candidate.toLowerCase());
    // With a one-letter name, everything is one letter away.
    if (distance < bestDistance && distance < name.length) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

type Rule = {
  pattern: RegExp;
  message: string;
  title: string;
  replace: (...groups: string[]) => string;
};

/** What the first word of a SQL clause is in PRQL. */
const CLAUSES: Record<string, { step: string; rest?: (text: string) => string }> = {
  where: { step: 'filter' },
  having: { step: 'filter' },
  limit: { step: 'take' },
  order: { step: 'sort', rest: (text) => text.replace(/^by\s+/i, '') },
  with: { step: 'derive' },
};

const WORD_RULES: Rule[] = [
  {
    pattern: /\band\b/gi,
    message: 'PRQL writes "and" as &&.',
    title: 'Replace with &&',
    replace: () => '&&',
  },
  {
    pattern: /\bor\b/gi,
    message: 'PRQL writes "or" as ||.',
    title: 'Replace with ||',
    replace: () => '||',
  },
  {
    pattern: /<>/g,
    message: 'PRQL writes "not equal" as !=.',
    title: 'Replace with !=',
    replace: () => '!=',
  },
  {
    pattern: /\bis\s+not\s+null\b/gi,
    message: 'PRQL compares with null using !=.',
    title: 'Replace with != null',
    replace: () => '!= null',
  },
  {
    pattern: /\bis\s+null\b/gi,
    message: 'PRQL compares with null using ==.',
    title: 'Replace with == null',
    replace: () => '== null',
  },
];

function applyRules(step: PrqlStep, source: string, rules: Rule[]): PrqlProblem | null {
  const masked = maskPrqlText(source.slice(step.start, step.end));
  let problem: PrqlProblem | null = null;
  for (const { pattern, message, title, replace } of rules) {
    const matches = [...masked.matchAll(pattern)];
    if (matches.length > 0) {
      const edits = matches.map((match) => ({
        start: step.start + match.index,
        end: step.start + match.index + match[0].length,
        text: replace(...match),
      }));
      if (problem) {
        problem.fixes[0].edits.push(...edits);
        problem.fixes[0].title = 'Fix all operators in this step';
      } else {
        problem = {
          message,
          span: { start: edits[0].start, end: edits[0].end },
          fixes: [{ title, edits }],
        };
      }
    }
  }
  return problem;
}

const FILTER_RULES: Rule[] = [
  {
    // `name:value` and `==`, `!=`, `<=`, `>=`, `~=` are fine.
    pattern: /(?<![=!<>~])=(?![=>])/g,
    message: 'PRQL compares with ==. A single = gives something a name.',
    title: 'Replace with ==',
    replace: () => '==',
  },
  ...WORD_RULES,
];

function explainStep(source: string, step: PrqlStep): PrqlProblem | null {
  const text = source.slice(step.start, step.end);
  const nameSpan = { start: step.start, end: step.start + step.name.length };
  const rest = text.slice(step.name.length).trim();

  const clause = CLAUSES[step.name.toLowerCase()];
  if (clause) {
    const newRest = clause.rest ? clause.rest(rest) : rest;
    return {
      message: `PRQL has no "${step.name}". The step is called ${clause.step}.`,
      span: nameSpan,
      fixes: [
        {
          title: `Replace with ${clause.step}`,
          edits: [{ start: step.start, end: step.end, text: `${clause.step} ${newRest}`.trim() }],
        },
      ],
    };
  }

  const masked = maskPrqlText(text);

  if (step.name === 'filter') return applyRules(step, source, FILTER_RULES);

  if (step.name === 'sort') {
    const direction =
      /^(sort\s+)\{?\s*([^\s{},]+(?:\s+(?:asc|desc))?(?:\s*,\s*[^\s{},]+(?:\s+(?:asc|desc))?)*)\s*\}?$/i.exec(
        masked,
      );
    if (direction && /\b(?:asc|desc)\b/i.test(direction[2])) {
      const start = text.indexOf(direction[2][0], direction[1].length);
      const columns = text
        .slice(start, start + direction[2].length)
        .split(',')
        .map((column) => {
          const [, name, order] = /^\s*(.+?)(?:\s+(asc|desc))?\s*$/i.exec(column)!;
          return order?.toLowerCase() === 'desc' ? `-${name}` : name;
        });
      const word = /\b(?:asc|desc)\b/i.exec(masked)!;
      return {
        message: 'PRQL sorts in descending order with a minus: sort {-column}.',
        span: {
          start: step.start + word.index,
          end: step.start + word.index + word[0].length,
        },
        fixes: [
          {
            title: `Replace with sort {${columns.join(', ')}}`,
            edits: [{ start: step.start, end: step.end, text: `sort {${columns.join(', ')}}` }],
          },
        ],
      };
    }
  }

  if (step.name === 'join') {
    const on = /^(join\s+(?:side:\w+\s+)?\S+)\s+on\s+(\w+)(?:\s*==?\s*(\w+))?$/i.exec(masked);
    if (on && (!on[3] || on[3] === on[2])) {
      return {
        message: 'PRQL writes the join condition in parentheses.',
        span: { start: step.start + on[1].length + 1, end: step.end },
        fixes: [
          {
            title: `Replace with (==${on[2]})`,
            edits: [{ start: step.start + on[1].length, end: step.end, text: ` (==${on[2]})` }],
          },
        ],
      };
    }
    const bare = /^(join\s+(?:side:\w+\s+)?\S+\s+\()(\w+)\)$/i.exec(masked);
    if (bare) {
      const start = step.start + bare[1].length;
      return {
        message: 'The two tables have to be compared: (==column).',
        span: { start, end: start + bare[2].length },
        fixes: [{ title: `Replace with ==${bare[2]}`, edits: [{ start, end: start, text: '==' }] }],
      };
    }
  }

  // `select a, b` needs braces.
  if (['select', 'derive', 'sort', 'group'].includes(step.name) && !/[({]/.test(masked)) {
    if (masked.includes(',')) {
      const comma = step.start + masked.indexOf(',');
      return {
        message: `Several columns need braces: ${step.name} {a, b}.`,
        span: { start: comma, end: comma + 1 },
        fixes: [
          {
            title: 'Add braces',
            edits: [{ start: step.start, end: step.end, text: `${step.name} {${rest}}` }],
          },
        ],
      };
    }
  }

  const words = applyRules(step, source, WORD_RULES);
  if (words) return words;

  if (!PRQL_TRANSFORMS.has(step.name)) {
    const similar = findSimilar(step.name, PRQL_TRANSFORMS);
    if (similar) {
      return {
        message: `Unknown step "${step.name}". Did you mean ${similar}?`,
        span: nameSpan,
        fixes: [{ title: `Replace with ${similar}`, edits: [{ ...nameSpan, text: similar }] }],
      };
    }
  }
  return null;
}

/** A name of the library where a value has to be, as in `filter count > 1`. */
function findReservedColumn(source: string, step: PrqlStep): PrqlProblem['span'] {
  const masked = maskPrqlText(source.slice(step.start, step.end));
  const pattern =
    /(?<![\p{L}\p{N}_.])([\p{L}_][\p{L}\p{N}_]*)(?=\s*(?:$|[,})\]]|[=!<>~]=|[<>+*/%|&-]))/gu;
  for (const match of masked.matchAll(pattern)) {
    const isArgument = /\bas\s+$/.test(masked.slice(0, match.index));
    if (!isArgument && match[1] !== 'this' && isPrqlLibraryName(match[1])) {
      const start = step.start + match.index;
      return { start, end: start + match[1].length };
    }
  }
  return null;
}

const unquote = (name: string) => name.replaceAll('`', '');

/** Turns an error of the compiler into a problem at the right place. */
export function explainCompilerError(source: string, error: PrqlError): PrqlProblem {
  const original: PrqlProblem = {
    message: [error.message, ...error.hints]
      .map((part) => part.trim().replace(/\.$/, ''))
      .filter(Boolean)
      .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}.`)
      .join(' '),
    span: error.span,
    fixes: [],
  };

  const position = findPrqlStep(source, error.span?.start ?? source.length);
  if (!position) return original;
  const step = position.pipeline.steps[position.index];
  if (error.span && error.span.start > step.end) return original;

  // The compiler complains about a query without `from` in its own terms.
  const { steps, declaration } = position.pipeline;
  if (!declaration && !['from', 'from_text'].includes(steps[0].name) && steps.length > 1) {
    const from = steps.find(({ name }) => name === 'from');
    const first = steps[0];
    if (from && !CLAUSES[first.name.toLowerCase()]) {
      const text = source.slice(from.start, from.end);
      return {
        message: 'A PRQL query starts with from. The other steps follow in the order they happen.',
        span: { start: first.start, end: first.start + first.name.length },
        fixes: [
          {
            title: 'Move from to the start',
            edits: [
              { start: first.start, end: first.start, text: `${text}\n` },
              { start: steps[steps.indexOf(from) - 1].end, end: from.end, text: '' },
            ],
          },
        ],
      };
    }
  }

  const explained = explainStep(source, step);
  if (explained) return explained;

  const word = findReservedColumn(source, step);
  if (word && /but found a type|expected type|found `?func/i.test(error.message)) {
    const name = source.slice(word.start, word.end);
    return {
      message: `"${name}" is a word of PRQL. If you mean the column, write this.${name}.`,
      span: word,
      fixes: [{ title: `Replace with this.${name}`, edits: [{ ...word, text: `this.${name}` }] }],
    };
  }

  // `Ambiguous name` lists what it could be. `this` is the query so far.
  if (error.span && /^ambiguous name/i.test(error.message)) {
    const options = /could be any of:\s*(.+)$/.exec(error.hints.join(' '))?.[1].split(/,\s*/) ?? [];
    const { span } = error;
    return {
      message: `Several tables have this column. Say which one: ${options.join(' or ')}.`,
      span,
      fixes: options.map((name) => ({
        title: `Replace with ${name}`,
        edits: [{ ...span, text: name }],
      })),
    };
  }

  const unknown = /^Unknown name `(.+)`$/.exec(error.message);
  if (error.span && unknown) {
    const { span } = error;
    const available =
      /available columns:\s*(.+)$/.exec(error.hints.join(' '))?.[1].split(/,\s*/) ?? [];
    const name = unquote(unknown[1]);
    const byShortName = new Map(available.map((column) => [column.split('.').at(-1)!, column]));
    const similar = findSimilar(name, byShortName.keys());
    const list = [...byShortName.keys()];
    return {
      message: similar
        ? `There is no column "${name}" at this step. Did you mean "${unquote(similar)}"?`
        : `There is no column "${name}" at this step.${
            list.length ? ` It has ${list.map((column) => `"${unquote(column)}"`).join(', ')}.` : ''
          }`,
      span,
      fixes: similar
        ? [{ title: `Replace with ${similar}`, edits: [{ ...span, text: similar }] }]
        : [],
    };
  }

  return original;
}

const DUCKDB_TYPES = /\b(INTEGER|DECIMAL|STRING|NULL)_LITERAL\b/g;

/** Where a name occurs in a step, outside of strings and comments. */
function findName(source: string, step: PrqlStep, name: string): PrqlProblem['span'] {
  const text = source.slice(step.start, step.end);
  const quoted = text.indexOf(`\`${name}\``);
  if (quoted >= 0) {
    return { start: step.start + quoted, end: step.start + quoted + name.length + 2 };
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u').exec(
    maskPrqlText(text),
  );
  if (!match) return null;
  return { start: step.start + match.index, end: step.start + match.index + name.length };
}

/**
 * Turns an error of DuckDB, which is about the generated SQL, into a problem of
 * the step that causes it.
 */
export function explainDatabaseError(source: string, step: PrqlStep, error: string): PrqlProblem {
  const message = error
    .replace(/^(?:Error:\s*)?(?:Binder|Catalog|Parser|Conversion|Invalid Input|IO) Error:\s*/i, '')
    .replace(/\n\s*(?:LINE \d+:|Candidate functions:)[\s\S]*$/, '')
    .replace(DUCKDB_TYPES, '$1')
    .trim();
  const stepSpan = { start: step.start, end: step.end };

  const column =
    /Referenced column "(.+?)" not found/.exec(message) ??
    /does not have a column named "(.+?)"/.exec(message);
  if (column) {
    const [, name] = column;
    const span = findName(source, step, name);
    const candidates = Array.from(
      (/Candidate bindings:[:\s]*(.+)/.exec(message)?.[1] ?? '').matchAll(/"((?:[^"]|"")+)"/g),
      (match) => match[1].split('.').at(-1)!,
    );
    const similar = findSimilar(name, candidates);
    return {
      message: `There is no column "${name}" at this step.${
        similar
          ? ` Did you mean "${similar}"?`
          : candidates.length
            ? ` There is ${candidates.map((candidate) => `"${candidate}"`).join(', ')}.`
            : ''
      }`,
      span: span ?? stepSpan,
      fixes:
        span && similar
          ? [
              {
                title: `Replace with ${similar}`,
                edits: [{ ...span, text: quotePrqlColumn(similar) }],
              },
            ]
          : [],
    };
  }

  const table = /Table with name "?(.+?)"? does not exist/.exec(message);
  if (table) {
    const [, name] = table;
    const span = findName(source, step, name.split('.').at(-1)!);
    const similar = /Did you mean "(.+?)"/.exec(message)?.[1];
    return {
      message: `There is no table "${name}".${similar ? ` Did you mean "${similar}"?` : ''}`,
      span: span ?? stepSpan,
      fixes:
        span && similar
          ? [
              {
                title: `Replace with ${similar}`,
                edits: [{ ...span, text: similar.split('.').map(quotePrqlName).join('.') }],
              },
            ]
          : [],
    };
  }

  const types = /No function matches the given name and argument types '(.+?)\((.*)\)'/.exec(
    message,
  );
  if (types) {
    const [, name, list] = types;
    const args = list.split(/,\s*(?![^()]*\))/);
    return {
      message: `${name} does not work with ${args.join(' and ')}. Convert with as, for example (column | as float).`,
      span: stepSpan,
      fixes: [],
    };
  }

  const compared = /Cannot compare values of type (.+?) and type (.+?)(?: -|$)/.exec(message);
  if (compared) {
    return {
      message: `Cannot compare ${compared[1]} with ${compared[2]}. Convert one of them, for example (column | as int).`,
      span: stepSpan,
      fixes: [],
    };
  }

  return { message: message.split('\n')[0], span: stepSpan, fixes: [] };
}

const EXCLUSION = /^select\s*!\s*\{([\s\S]*)\}$/;

/** The columns of `select !{...}`, or null for any other step. */
export const getExcludedColumns = (text: string): string[] | null =>
  EXCLUSION.exec(text)?.[1]
    .split(',')
    .map((column) => column.trim())
    .filter(Boolean) ?? null;

/**
 * prqlc 0.13 forgets the first of two `select !{...}` in a query unless the
 * columns are known, and the excluded columns come back without an error.
 */
export function findPrqlWarnings(source: string): PrqlProblem[] {
  const problems: PrqlProblem[] = [];
  for (const { steps } of parsePrqlPipelines(source)) {
    let first: { step: PrqlStep; columns: string[] } | null = null;
    for (const step of steps) {
      const columns = getExcludedColumns(source.slice(step.start, step.end));
      if (columns && first) {
        const all: string[] = [...new Set([...first.columns, ...columns])];
        // Remove the second step together with what separates it.
        const before = steps[steps.indexOf(step) - 1].end;
        problems.push({
          isWarning: true,
          message: `PRQL forgets the earlier select !{${first.columns.join(', ')}}, so those columns come back. Exclude all columns in one step.`,
          span: { start: step.start, end: step.end },
          fixes: [
            {
              title: 'Combine both steps',
              edits: [
                {
                  start: first.step.start,
                  end: first.step.end,
                  text: `select !{${all.join(', ')}}`,
                },
                { start: before, end: step.end, text: '' },
              ],
            },
          ],
        });
        first = { step, columns: all };
      } else if (columns) {
        first = { step, columns };
      } else if (['select', 'aggregate', 'group'].includes(step.name)) {
        first = null;
      }
    }
  }
  return problems;
}

/** The message with the line it is about, for places outside of the editor. */
export function describeProblem(source: string, { message, span }: PrqlProblem): string {
  return span ? `Line ${source.slice(0, span.start).split('\n').length}: ${message}` : message;
}

export const describeCompilerError = (source: string, error: PrqlError): string =>
  describeProblem(source, explainCompilerError(source, error));
