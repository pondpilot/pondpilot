/**
 * Explains what is wrong with a query and offers corrections. Most mistakes in
 * PRQL are SQL habits, and the compiler reports them in terms of its own types.
 */
import type { PrqlError } from './compiler';
import { findSqlHabit, SqlHabitContext } from './habits';
import { isPrqlLibraryName, quotePrqlColumn, quotePrqlName } from './names';
import {
  findPrqlStep,
  getPrqlComments,
  hasPrqlComments,
  maskPrqlText,
  parsePrqlPipelines,
  PRQL_OPAQUE_TEXT,
  PRQL_TRANSFORMS,
  PrqlStep,
  PrqlStepPosition,
} from './pipeline';
import { PRQL_REFERENCE } from './reference';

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

/** A whole word. `\b` would find `or` in `señor`. */
const word = (pattern: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`, 'giu');

const WORD_RULES: Rule[] = [
  {
    pattern: word('and'),
    message: 'PRQL writes "and" as &&.',
    title: 'Replace with &&',
    replace: () => '&&',
  },
  {
    pattern: word('or'),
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
    pattern: word('is\\s+not\\s+null'),
    message: 'PRQL compares with null using !=.',
    title: 'Replace with != null',
    replace: () => '!= null',
  },
  {
    pattern: word('is\\s+null'),
    message: 'PRQL compares with null using ==.',
    title: 'Replace with == null',
    replace: () => '== null',
  },
];

/** Without the corrections that would delete a comment together with the old text. */
function keepComments(source: string, problem: PrqlProblem): PrqlProblem {
  const deletesComment = ({ start, end, text }: PrqlFix['edits'][number]) =>
    getPrqlComments(source.slice(start, end)).length > getPrqlComments(text).length;
  return { ...problem, fixes: problem.fixes.filter((fix) => !fix.edits.some(deletesComment)) };
}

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

/** The items of a list as they are written, without the commas inside of names. */
function splitAtCommas(text: string, masked: string, start: number, end: number): string[] {
  const items: string[] = [];
  let from = start;
  for (let index = start; index <= end; index += 1) {
    if (index === end || masked[index] === ',') {
      const item = text.slice(from, index).trim();
      if (item) items.push(item);
      from = index + 1;
    }
  }
  return items;
}

const applyFix = (source: string, { edits }: PrqlFix): string =>
  [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), source);

function getFixTitle(text: string): string {
  const [firstLine] = text.split('\n');
  return `Replace with ${firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine}`;
}

/** Corrects everything in a step, as one habit seldom comes alone. */
function correctStep(text: string, context: SqlHabitContext): string {
  let corrected = text;
  for (let round = 0; round < 10; round += 1) {
    const [name] = /^[\p{L}_]*/u.exec(corrected)!;
    // Some corrections add a step of their own.
    const end = corrected.search(/\n(?=group this)/);
    const first = end < 0 ? corrected : corrected.slice(0, end);
    const problem = explainStep(first, { name, start: 0, end: first.length }, context);
    if (problem?.fixes.length !== 1) break;
    const next = applyFix(first, problem.fixes[0]) + corrected.slice(first.length);
    if (next === corrected) break;
    corrected = next;
  }
  return corrected;
}

function explainStep(source: string, step: PrqlStep, context: SqlHabitContext): PrqlProblem | null {
  const text = source.slice(step.start, step.end);
  const nameSpan = { start: step.start, end: step.start + step.name.length };
  const rest = text.slice(step.name.length).trim();

  const habit = findSqlHabit(text, context);
  const clause = CLAUSES[step.name.toLowerCase()];
  // `having count(*) > 5` needs more than another name.
  if (clause && !(habit?.text === null && /^having$/i.test(step.name))) {
    const newRest = clause.rest ? clause.rest(rest) : rest;
    const renamed = `${clause.step} ${newRest}`.trim();
    const corrected = correctStep(renamed, context);
    return {
      message: `PRQL has no "${step.name}". The step is called ${clause.step}.`,
      span: nameSpan,
      fixes: [
        {
          title: corrected === renamed ? `Replace with ${clause.step}` : getFixTitle(corrected),
          edits: [{ start: step.start, end: step.end, text: corrected }],
        },
      ],
    };
  }

  if (habit) {
    const { message, span } = habit;
    const corrected = habit.text === null ? null : correctStep(habit.text, context);
    return {
      message,
      span: { start: step.start + span.start, end: step.start + span.end },
      fixes:
        corrected === null
          ? []
          : [
              {
                title: getFixTitle(corrected),
                edits: [{ start: step.start, end: step.end, text: corrected }],
              },
            ],
    };
  }

  const masked = maskPrqlText(text);

  if (step.name === 'filter') return applyRules(step, source, FILTER_RULES);

  if (step.name === 'sort') {
    const word = /\b(?:asc|desc)\b/i.exec(masked);
    const list = /^sort\s+(\{?)([\s\S]*?)(\}?)$/.exec(masked);
    if (word && list && !/[({[]/.test(list[2])) {
      const start = masked.length - list[2].length - list[3].length;
      const columns = splitAtCommas(text, masked, start, start + list[2].length).map((column) => {
        const [, name, order] = /^(.+?)(?:\s+(asc|desc))?$/is.exec(column)!;
        const isName = /^[\w.`]+$/.test(name) || /^`[^`]*`$/.test(name);
        if (order?.toLowerCase() !== 'desc') return name;
        return isName ? `-${name}` : `-(${name})`;
      });
      return {
        message: 'PRQL sorts in descending order with a minus: sort {-column}.',
        span: {
          start: step.start + word.index,
          end: step.start + word.index + word[0].length,
        },
        // Between the columns, a comment would end up behind a minus.
        fixes: hasPrqlComments(text)
          ? []
          : [
              {
                title: `Replace with sort {${columns.join(', ')}}`,
                edits: [{ start: step.start, end: step.end, text: `sort {${columns.join(', ')}}` }],
              },
            ],
      };
    }
  }

  if (step.name === 'join') {
    const on = /^(join\s+(?:side:\w+\s+)?\S+)\s+on\s+([\w`]+)(?:\s*==?\s*([\w`]+))?$/i.exec(masked);
    if (on) {
      const words = text.slice(on[1].length).match(/`[^`]*`|[^\s=]+/g)!;
      const [, left, right = left] = words;
      if (left === right) {
        return {
          message: 'PRQL writes the join condition in parentheses.',
          span: { start: step.start + on[1].length + 1, end: step.end },
          fixes: [
            {
              title: `Replace with (==${left})`,
              edits: [{ start: step.start + on[1].length, end: step.end, text: ` (==${left})` }],
            },
          ],
        };
      }
    }
    const bare = /^(join\s+(?:side:\w+\s+)?\S+\s+\()(\w+)\)$/i.exec(masked);
    if (bare) {
      const start = step.start + bare[1].length;
      return {
        message: 'The two tables have to be compared: (==column).',
        span: { start, end: start + bare[2].length },
        fixes: [{ title: 'Compare it in both tables', edits: [{ start, end: start, text: '==' }] }],
      };
    }
  }

  // `select a, b` needs braces.
  if (['select', 'derive', 'sort', 'group'].includes(step.name) && !/[({[]/.test(masked)) {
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

/** Whether a table of the query, by its name there, has a column. Undefined if that is unknown. */
export type PrqlColumnLookup = (table: string, column: string) => boolean | undefined;

function explainError(
  source: string,
  error: PrqlError,
  hasColumn: PrqlColumnLookup = () => undefined,
): PrqlProblem {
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

  const explained = explainStep(source, step, {
    previousStep: steps[position.index - 1]?.name.toLowerCase(),
    nextStep: steps[position.index + 1]?.name.toLowerCase(),
    variables: Array.from(source.matchAll(/^let\s+(\w+)/gm), (match) => match[1]),
  });
  if (explained) return explained;

  const text = source.slice(step.start, step.end);
  const { signature } = PRQL_REFERENCE.get(step.name) ?? {};
  const isIncomplete =
    maskPrqlText(text).trim() === step.name ||
    (['join', 'group', 'window', 'loop'].includes(step.name) &&
      /Argument might be missing/.test(original.message));
  if (signature && isIncomplete) {
    return {
      message: `The step is not complete. It is written as: ${signature}.`,
      span: { start: step.start, end: step.end },
      fixes: [],
    };
  }
  const found = /^expected .*, but (?:(didn't find anything)|found (.+))/i.exec(error.message);
  if (found && /^expected one of/i.test(error.message)) {
    original.message = found[1]
      ? 'Something is missing at the end of this step.'
      : `Unexpected ${found[2].replace(/\.$/, '')}. Something is missing in front of it, or it does not belong here.`;
  }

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
    const hint = error.hints.find((text) => text.startsWith('could be any of:')) ?? '';
    const all = hint
      .replace(/^could be any of:\s*/, '')
      .split(/,\s*/)
      .filter(Boolean);
    // The compiler does not know the tables, but the database does.
    const possible = all.filter((name) => {
      const parts = name.split('.').map(unquote);
      return parts.length !== 2 || hasColumn(parts[0], parts[1]) !== false;
    });
    const options = possible.length > 0 ? possible : all;
    const { span } = error;
    return {
      message:
        options.length === 1
          ? `After a join, a column needs its table: ${options[0]}.`
          : `Several tables have this column. Say which one: ${options.join(' or ')}.`,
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

/** Turns an error of the compiler into a problem at the right place. */
export const explainCompilerError = (
  source: string,
  error: PrqlError,
  hasColumn?: PrqlColumnLookup,
): PrqlProblem => keepComments(source, explainError(source, error, hasColumn));

const DUCKDB_TYPES = /\b(INTEGER|DECIMAL|STRING|NULL)_LITERAL\b/g;

const IS_ASSIGNED = /^\s*=(?!=)/;

/** Where a step uses a name, outside of strings and comments. `name = ` defines it. */
function findName(
  source: string,
  step: PrqlStep,
  name: string,
  findsDefinition = false,
): PrqlProblem['span'] {
  const text = source.slice(step.start, step.end);
  for (const { 0: part, index } of text.matchAll(PRQL_OPAQUE_TEXT)) {
    const isUsed = findsDefinition || !IS_ASSIGNED.test(text.slice(index + part.length));
    if (part === `\`${name}\`` && isUsed) {
      return { start: step.start + index, end: step.start + index + part.length };
    }
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_]${findsDefinition ? '' : '|\\s*=(?!=)'})`,
    'u',
  ).exec(maskPrqlText(text));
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
                edits: [
                  {
                    ...span,
                    // `o.count` works as it is, but `count` needs `this.`.
                    text:
                      source[span.start - 1] === '.'
                        ? quotePrqlName(similar)
                        : quotePrqlColumn(similar),
                  },
                ],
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
export function getExcludedColumns(text: string): string[] | null {
  const masked = maskPrqlText(text);
  const match = EXCLUSION.exec(masked);
  if (!match) return null;
  const end = text.length - 1;
  return splitAtCommas(text, masked, end - match[1].length, end);
}

const getShortName = (column: string) => unquote(column.split('.').at(-1)!);

export type PrqlWarning = PrqlProblem & {
  /**
   * The warning is wrong if none of these columns are left after the step. Only
   * the database knows that for sure.
   */
  returning?: { position: PrqlStepPosition; columns: string[] };
};

const COLUMN = '(?:[\\p{L}_][\\p{L}\\p{N}_]*|`[^`]*`)(?:\\.(?:[\\p{L}_][\\p{L}\\p{N}_]*|`[^`]*`))*';

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

/** What a text stands for, or null for an escape that is not known here. */
function readText(body: string): string | null {
  let isKnown = true;
  const text = body.replace(
    /\\(?:u\{([0-9a-f]{1,6})\}|x([0-9a-f]{2})|([\s\S]))/gi,
    (_, unicode, byte, char) => {
      const code = parseInt(unicode ?? byte ?? '', 16);
      if (code <= 0x10ffff) return String.fromCodePoint(code);
      if (/[\\"']/.test(char ?? '')) return char;
      if (!ESCAPES[char]) isKnown = false;
      return ESCAPES[char] ?? '';
    },
  );
  return isKnown ? text : null;
}

/**
 * prqlc 0.13 only escapes a quote on its own. It takes two of them for one that
 * is escaped already, and the same for a quote behind a backslash.
 */
function findChangedTexts(source: string): PrqlWarning[] {
  const warnings: PrqlWarning[] = [];
  for (const { 0: part, index } of source.matchAll(PRQL_OPAQUE_TEXT)) {
    const text = /^([a-z]?)("""|'''|"|')([\s\S]*)\2$/.exec(part);
    if (!text || /[rs]/.test(text[1])) continue;
    const value = readText(text[3]);
    if (value === null || !/['\\]'/.test(value)) continue;
    // Raw SQL is not changed. There, braces stand for a column.
    const sql = `'${value.replaceAll("'", "''")}'`
      .replace(/[\\"]/g, '\\$&')
      .replace(/[{}]/g, '$&$&')
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t');
    const span = { start: index, end: index + part.length };
    warnings.push({
      isWarning: true,
      message: value.includes("''")
        ? 'PRQL turns two single quotes in a row into one, so this finds another text.'
        : 'PRQL does not escape a single quote behind a backslash.',
      span,
      fixes: text[1]
        ? []
        : [{ title: 'Write the text in SQL', edits: [{ ...span, text: `s"${sql}"` }] }],
    });
  }
  return warnings;
}

/** Steps that compile, but not to what they look like. */
function findSilentSteps(source: string): PrqlWarning[] {
  const warnings: PrqlWarning[] = [];
  for (const step of parsePrqlPipelines(source).flatMap(({ steps }) => steps)) {
    const text = source.slice(step.start, step.end);
    const masked = maskPrqlText(text);
    if (step.name === 'filter') {
      // `filter a = null` gives the condition `null` the name `a`, and finds nothing.
      const problem = applyRules(step, source, FILTER_RULES.slice(0, 1));
      if (problem) warnings.push({ ...problem, isWarning: true });
    }
    // `sum(a) + 1` adds one to every value, and then sums.
    const call =
      /(?<![\p{L}\p{N}_.])((?:sum|average|min|max|stddev|count_distinct)\([^()]*\))\s*[-+*/%]/gu;
    for (const match of masked.matchAll(call)) {
      const start = step.start + match.index;
      const span = { start, end: start + match[1].length };
      const written = source.slice(span.start, span.end);
      warnings.push({
        isWarning: true,
        message: `PRQL calculates what follows ${written} first, for each row.`,
        span,
        fixes: [{ title: `Replace with (${written})`, edits: [{ ...span, text: `(${written})` }] }],
      });
    }
    const count = new RegExp(`(?<![\\p{L}\\p{N}_.])count\\s+(?!this\\b)(${COLUMN})`, 'gu');
    for (const match of masked.matchAll(count)) {
      const start = step.start + match.index;
      const span = { start, end: start + match[0].length };
      const column = source.slice(span.end - match[1].length, span.end);
      warnings.push({
        isWarning: true,
        message: `This counts all rows, also those where ${column} is empty.`,
        span,
        fixes: [
          { title: 'Count all rows: count this', edits: [{ ...span, text: 'count this' }] },
          {
            title: `Count only the rows with a value in ${column}`,
            edits: [{ ...span, text: `s"count({${column.replaceAll('\\', '\\\\')}})"` }],
          },
        ],
      });
    }
  }
  return warnings;
}

/** Steps that can stand between two exclusions without changing which columns exist. */
const SIMPLE_STEPS = new Set(['derive', 'filter', 'sort', 'take']);

/**
 * prqlc 0.13 forgets the first of two `select !{...}` in a query unless the
 * columns are known, and the excluded columns come back without an error.
 */
export function findPrqlWarnings(source: string): PrqlWarning[] {
  const warnings: PrqlWarning[] = [...findChangedTexts(source), ...findSilentSteps(source)];

  for (const pipeline of parsePrqlPipelines(source)) {
    const { steps } = pipeline;
    let first: { index: number; columns: string[] } | null = null;
    let areColumnsKnown = false;

    for (const [index, step] of steps.entries()) {
      const text = source.slice(step.start, step.end);
      const columns = getExcludedColumns(text);
      if (columns && first && !areColumnsKnown) {
        const between = steps.slice(first.index + 1, index);
        // An excluded column can only be mentioned again if a step defines it.
        const returning = first.columns.filter(
          (column) => !between.some((other) => findName(source, other, getShortName(column), true)),
        );
        if (returning.length > 0) {
          const old = steps[first.index];
          const all = [...new Set([...first.columns, ...columns])].join(', ');
          const canCombine =
            returning.length === first.columns.length &&
            between.every(({ name }) => SIMPLE_STEPS.has(name));
          const warning: PrqlProblem = {
            isWarning: true,
            message: `PRQL forgets the earlier select !{${first.columns.join(', ')}}, so those columns come back. Exclude all columns in one step.`,
            span: { start: step.start, end: step.end },
            // The steps in between may need what the second one excludes.
            fixes: canCombine
              ? [
                  {
                    title: 'Combine both steps',
                    edits: [
                      { start: steps[first.index - 1]?.end ?? old.start, end: old.end, text: '' },
                      { start: step.start, end: step.end, text: `select !{${all}}` },
                    ],
                  },
                ]
              : [],
          };
          warnings.push({
            ...keepComments(source, warning),
            returning: { position: { pipeline, index }, columns: returning.map(getShortName) },
          });
        }
        first = { index, columns };
      } else if (columns) {
        first = { index, columns };
      } else if (
        step.name === 'select' ||
        step.name === 'aggregate' ||
        (step.name === 'group' && /\baggregate\b/.test(maskPrqlText(text)))
      ) {
        first = null;
        areColumnsKnown = true;
      } else if (step.name === 'join' || step.name === 'append') {
        areColumnsKnown = false;
      }
    }
  }
  return warnings;
}

/** The message with the line it is about, for places outside of the editor. */
export function describeProblem(source: string, { message, span }: PrqlProblem): string {
  return span ? `Line ${source.slice(0, span.start).split('\n').length}: ${message}` : message;
}

export const describeCompilerError = (source: string, error: PrqlError): string =>
  describeProblem(source, explainCompilerError(source, error));
