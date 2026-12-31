/**
 * SQL that people write in a PRQL query out of habit, and how PRQL says it.
 * This only looks at steps that the compiler has refused.
 */
import { getPrqlComments, maskPrqlText } from './pipeline';
import { PRQL_REFERENCE } from './reference';

export type SqlHabit = {
  message: string;
  /** What to mark, from the start of the step. */
  span: { start: number; end: number };
  /** The whole step, corrected. Null if only a person can do that. */
  text: string | null;
};

/** What a correction depends on, apart from the text of the step. */
export type SqlHabitContext = {
  previousStep?: string;
  nextStep?: string;
  /** Names from `let`, which are no mistake. */
  variables?: string[];
};

const NAME = '(?:[\\p{L}_][\\p{L}\\p{N}_]*|`[^`]*`)';
const COLUMN = `${NAME}(?:\\.${NAME})*`;

/** The functions of SQL that PRQL calls by another name. */
const FUNCTIONS: Record<string, string> = {
  avg: 'average',
  mean: 'average',
  ...Object.fromEntries(
    ['lower', 'upper', 'trim', 'ltrim', 'rtrim', 'length'].map((name) => [name, `text.${name}`]),
  ),
  ...Object.fromEntries(
    ['abs', 'floor', 'ceil', 'sqrt', 'exp', 'ln', 'log10'].map((name) => [name, `math.${name}`]),
  ),
};

/** These keep their name in PRQL. */
const SAME_FUNCTIONS = new Set(['sum', 'min', 'max', 'stddev', 'average', 'count_distinct']);

type Part = { start: number; end: number };

/** The parts between commas, if those are not inside of other brackets. */
function splitList(masked: string, start: number, end: number): Part[] {
  const parts: Part[] = [];
  let depth = 0;
  let from = start;
  for (let index = start; index <= end; index += 1) {
    const char = masked[index];
    if (index === end || (char === ',' && depth === 0)) {
      if (masked.slice(from, index).trim()) parts.push({ start: from, end: index });
      from = index + 1;
    } else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
  }
  return parts;
}

/** The end of the bracket that opens at the index, or -1. */
function findClosing(masked: string, open: number): number {
  let depth = 0;
  for (let index = open; index < masked.length; index += 1) {
    if ('([{'.includes(masked[index])) depth += 1;
    else if (')]}'.includes(masked[index])) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Words that only SQL knows. In braces, they would turn into columns. */
const SQL_WORDS =
  /\b(?:interval|distinct|is|from|for|over|filter|order|partition|by|as|at|like|ilike|in|between|case|when|then|else|end|exists|select|array|cast|using|within)\b/i;

/**
 * SQL for the inside of an s-string: columns in braces, texts in single quotes.
 * Null if that could mean something else than what was written.
 */
function toRawSql(text: string): string | null {
  const masked = maskPrqlText(text);
  // Texts with a prefix, dates, and operators that only PRQL has.
  if (/(?<![\p{L}\p{N}_])[a-z]["']|@|\?\?|&&|\|\||==|~=|#|\\/u.test(text)) return null;
  if (SQL_WORDS.test(masked.replace(/x{2,}/g, ''))) return null;
  const pattern = new RegExp(`"([^"]*)"|'([^']*)'|(${COLUMN})(\\s*\\()?|[{}]`, 'gu');
  return text.replace(pattern, (part, double, single, column, call) => {
    const quoted = double ?? single;
    if (quoted !== undefined) {
      return `'${quoted.replaceAll("'", "''").replace(/[{}]/g, '$&$&')}'`;
    }
    if (column) {
      return call || /^(?:null|true|false|and|or|not)$/i.test(column) ? part : `{${column}}`;
    }
    return part + part;
  });
}

const replace = (text: string, { start, end }: Part, by: string) =>
  text.slice(0, start) + by + text.slice(end);

const spanOf = (match: RegExpExecArray): Part => ({
  start: match.index,
  end: match.index + match[0].length,
});

function findJoin(text: string, masked: string): SqlHabit | null {
  const pattern = new RegExp(
    `^(?:(left|right|full|inner)\\s+(?:outer\\s+)?)?join\\s+(side:\\w+\\s+)?(?:(${NAME})\\s*=\\s*)?(${COLUMN})` +
      `(?:\\s+(?:as\\s+)?(?!on\\b|using\\b)(${NAME}))?(\\s*\\(.*\\)|\\s+on\\s+.+|\\s+using\\s*\\(.*\\))?$`,
    'isu',
  );
  // Names in backticks are only in the text itself.
  const match = getPrqlComments(text).length > 0 ? null : pattern.exec(text);
  if (!match || !masked) return null;
  const [, side, given, alias = match[5], , , rest = ''] = match;
  const isSql = side || match[5] || /^\s+(?:on|using)\b/i.test(rest);
  if (!isSql) return null;

  const table = match[4];
  const restText = rest.trim();
  let condition = restText;
  const using = /^using\s*\(([\s\S]*)\)$/i.exec(restText);
  const on = /^on\s+([\s\S]+)$/i.exec(restText);
  if (using) {
    condition = `(${using[1]
      .split(',')
      .map((name) => `==${name.trim()}`)
      .join(' && ')})`;
  } else if (on) {
    const body = on[1].trim().replace(/^\(([\s\S]*)\)$/, '$1');
    const parts = body.split(/\s+and\s+|\s*&&\s*/i).map((part) => {
      const equal = new RegExp(`^(${COLUMN})\\s*={1,2}\\s*(${COLUMN})$`, 'u').exec(part.trim());
      // `on id`, which people expect to work.
      if (new RegExp(`^${NAME}$`, 'u').test(part.trim())) return `==${part.trim()}`;
      if (!equal) return null;
      const [left, right] = [equal[1], equal[2]];
      const nameOf = (column: string) => column.match(new RegExp(NAME, 'gu'))!.at(-1)!;
      if (nameOf(left) === nameOf(right)) return `==${nameOf(left)}`;
      // `that` is the table that comes in. Without any table, nobody knows which one is meant.
      const newTable = alias ?? nameOf(table);
      const owners = [left, right].map((column) =>
        column.includes('.') ? (column.split('.')[0] === newTable ? 'that' : 'this') : null,
      );
      if (!owners[0] && !owners[1]) return null;
      const write = (column: string, other: string | null) =>
        column.includes('.') ? column : `${other === 'that' ? 'this' : 'that'}.${column}`;
      return `${write(left, owners[1])} == ${write(right, owners[0])}`;
    });
    if (parts.includes(null)) {
      return {
        message: 'PRQL writes the join condition in parentheses: join customers (==id).',
        span: { start: 0, end: text.length },
        text: null,
      };
    }
    condition = `(${parts.join(' && ')})`;
  }
  const kind = side && !/inner/i.test(side) ? `side:${side.toLowerCase()} ` : (given ?? '');
  return {
    message: side
      ? 'PRQL names the kind of a join behind it: join side:left customers (==id).'
      : 'PRQL writes the join condition in parentheses: join customers (==id).',
    span: {
      start: side || !restText ? 0 : text.length - restText.length,
      end: text.length,
    },
    text: `join ${kind}${alias ? `${alias}=` : ''}${table} ${condition}`.trim(),
  };
}

/** Whole steps that PRQL does in another way. */
function findStep(text: string, masked: string, context: SqlHabitContext): SqlHabit | null {
  const word = /^\w+/.exec(masked)?.[0].toLowerCase() ?? '';
  const span = { start: 0, end: word.length };

  if (/^(?:left|right|full|inner|join)$/.test(word)) return findJoin(text, masked);

  const union = /^union(?:\s+all)?\s+/i.exec(masked);
  if (union) {
    return {
      message: 'PRQL adds the rows of another table with append. It keeps duplicates.',
      span,
      text: `append ${text.slice(union[0].length)}`,
    };
  }

  const distinct = /^(select\s+)?distinct\b\s*/i.exec(masked);
  if (distinct) {
    const rest = text.slice(distinct[0].length).trim();
    return {
      message: 'PRQL keeps different rows with group this (take 1).',
      span: {
        start: distinct[0].toLowerCase().indexOf('distinct'),
        end: distinct[0].trimEnd().length,
      },
      text: rest ? `select ${toList(rest)}\ngroup this (take 1)` : 'group this (take 1)',
    };
  }

  const star = /^select\s+\{?\s*\*\s*(,?)/i.exec(masked);
  if (star) {
    const rest = text
      .slice(star[0].length)
      .trim()
      .replace(star[0].includes('{') ? /\}$/ : /$^/, '')
      .trim();
    return {
      message: star[1]
        ? 'PRQL adds columns to all others with derive.'
        : 'A PRQL query has all columns without a select.',
      span: { start: star[0].indexOf('*'), end: star[0].indexOf('*') + 1 },
      text: star[1] && rest ? `derive ${toList(rest)}` : null,
    };
  }

  const limited = /^(?:(?:take|limit)\s+(\d+)\s+)?offset\s+(\d+)$/i.exec(masked);
  if (limited) {
    const first = Number(limited[2]) + 1;
    return {
      message: 'PRQL takes a range of rows: take 11..20.',
      span: { start: 0, end: text.length },
      // Two steps for one range would start to count again.
      text: ['take', 'limit'].includes(context.previousStep ?? '')
        ? null
        : `take ${first}..${limited[1] ? first + Number(limited[1]) - 1 : ''}`,
    };
  }

  const groupBy = /^group\s+by\s+/i.exec(masked);
  if (groupBy) {
    return {
      message: 'PRQL groups with braces, and the steps for each group follow in parentheses.',
      span: { start: 0, end: groupBy[0].trimEnd().length },
      // `group by 1` means a column by its place, which PRQL does not know.
      text:
        /^\s*\{?\s*\d/.test(text.slice(groupBy[0].length)) || context.nextStep === 'aggregate'
          ? null
          : `group ${toList(text.slice(groupBy[0].length))} (\n  aggregate {rows = count this}\n)`,
    };
  }

  const aggregate = /\b(?:count|sum|avg|min|max|median)\s*\(/i;
  const having = /^(?:having|filter)\s/i.test(masked) && aggregate.exec(masked);
  if (having) {
    return {
      message:
        'First give the number a name in aggregate {rows = count this}, and then filter rows > 5.',
      span: { start: having.index, end: having.index + having[0].length - 1 },
      text: null,
    };
  }
  const selected = /^select\s/i.test(masked) && aggregate.exec(masked);
  if (selected) {
    const body = /^select\s+(\{?)/i.exec(masked)!;
    const end = body[1] ? findClosing(masked, body[0].length - 1) : masked.length;
    const isOnlyNumbers = splitList(masked, body[0].length, end).every((part) =>
      /^\s*(?:[\w]+\s*=\s*)?(?:count|sum|avg|min|max|median)\s*\([^()]*\)\s*(?:as\s+\w+\s*)?$/i.test(
        masked.slice(part.start, part.end),
      ),
    );
    return {
      message:
        'select keeps every row. For one row, use aggregate {rows = count this}. For one per value, put that into group {region} (…).',
      span: { start: 0, end: 6 },
      text: isOnlyNumbers ? `aggregate ${toList(text.slice(6))}` : null,
    };
  }
  return null;
}

function toList(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('{') ? trimmed : `{${trimmed}}`;
}

/** `amount * 2 as net` becomes `net = amount * 2`. */
function findAlias(text: string, masked: string): SqlHabit | null {
  const step = /^(?:select|derive|aggregate|group)\s+(\{?)/.exec(masked);
  if (!step) return null;
  const start = step[0].length;
  const end = step[1] ? findClosing(masked, start - 1) : masked.length;
  if (end < 0) return null;

  let changed = text;
  let found: Part | null = null;
  for (const part of splitList(masked, start, end).reverse()) {
    const item = masked.slice(part.start, part.end);
    const alias = new RegExp(`^(\\s*)(\\S[\\s\\S]*?)\\s+as\\s+(${NAME})(\\s*)$`, 'iu').exec(item);
    // `(a | as int)` is a cast.
    const isCast = alias && /\|\s*$/.test(alias[2]);
    const isNested = alias && alias[2].split(/[([{]/).length !== alias[2].split(/[)\]}]/).length;
    if (alias && !isCast && !isNested) {
      const from = part.start + alias[1].length;
      const value = text.slice(from, from + alias[2].length);
      const to = part.end - alias[4].length;
      const name = text.slice(to - alias[3].length, to).replace(/^"(.*)"$/, '`$1`');
      changed = replace(changed, { start: from, end: to }, `${name} = ${value}`);
      found = { start: from + alias[2].length, end: to };
    }
  }
  return (
    found && {
      message: 'PRQL puts the new name first: net = amount * 0.8.',
      span: found,
      text: changed,
    }
  );
}

function findCase(text: string, masked: string): SqlHabit | null {
  const match = /\bcase\s+when\b([\s\S]*?)\bend\b/i.exec(masked);
  if (!match) return null;
  const message = 'PRQL writes case [condition => value, true => other].';
  if (/\bcase\b/i.test(match[0].slice(4))) return { message, span: spanOf(match), text: null };
  const branches: string[] = [];
  const body = text.slice(match.index, match.index + match[0].length);
  const maskedBody = match[0];
  const pattern = /\bwhen\b([\s\S]*?)\bthen\b([\s\S]*?)(?=\bwhen\b|\belse\b|\bend\b)/gi;
  for (const branch of maskedBody.matchAll(pattern)) {
    const at = branch.index + 4;
    const condition = body.slice(at, at + branch[1].length).trim();
    const valueAt = at + branch[1].length + 4;
    const value = body.slice(valueAt, valueAt + branch[2].length).trim();
    branches.push(`${correctCondition(condition)} => ${value}`);
  }
  const other = /\belse\b([\s\S]*?)\bend\b/i.exec(maskedBody);
  if (other) {
    const at = other.index + 4;
    branches.push(`true => ${body.slice(at, at + other[1].length).trim()}`);
  }
  return {
    message,
    span: spanOf(match),
    text: replace(text, spanOf(match), `case [${branches.join(', ')}]`),
  };
}

/** The condition of a `when` is not a step, so no other rule would see it. */
const correctCondition = (condition: string) =>
  outsideOfTexts(condition, (part) =>
    part
      .replace(/(?<![=!<>~])=(?![=>])/g, '==')
      .replace(/<>/g, '!=')
      .replace(/\bis\s+not\s+null\b/gi, '!= null')
      .replace(/\bis\s+null\b/gi, '== null')
      .replace(/\band\b/gi, '&&')
      .replace(/\bor\b/gi, '||'),
  );

const outsideOfTexts = (text: string, change: (part: string) => string) =>
  text
    .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/)
    .map((part, index) => (index % 2 ? part : change(part)))
    .join('');

/** `in`, `between`, `like` and `not`, which are functions in PRQL. */
/** Whether the name at the index is only the end of `a * b` or `f(a)`. */
const isPartOfMore = (masked: string, index: number) =>
  /[-+*/%)\].]\s*$/.test(masked.slice(0, index));

function findCondition(text: string, masked: string): SqlHabit | null {
  const operand = `(?<![\\p{L}\\p{N}_.|])(${COLUMN})\\s+(not\\s+)?`;
  const list = new RegExp(`${operand}in\\s*([([])`, 'iu').exec(masked);
  const pick = (match: RegExpExecArray) => text.slice(match.index, match.index + match[1].length);
  if (list && !/\|\s*$/.test(masked.slice(0, list.index))) {
    const open = list.index + list[0].length - 1;
    const close = findClosing(masked, open);
    if (close > 0) {
      const values = text.slice(open + 1, close).trim();
      const call = `${list[2] ? '!' : ''}(${pick(list)} | in [${values}])`;
      return {
        message: 'In PRQL, in is a function: (region | in ["north", "south"]).',
        span: { start: list.index, end: close + 1 },
        text:
          /^select\b/i.test(values) || isPartOfMore(masked, list.index)
            ? null
            : replace(text, { start: list.index, end: close + 1 }, call),
      };
    }
  }

  const range = new RegExp(
    `${operand}between\\s+(\\S+)\\s+(?:and|&&)\\s+([^\\s,)}\\]]+)`,
    'iu',
  ).exec(masked);
  if (range) {
    const at = range.index + range[0].length;
    const upper = text.slice(at - range[4].length, at);
    const lowerAt = masked.indexOf(range[3], range.index + range[1].length + 8);
    const lower = text.slice(lowerAt, lowerAt + range[3].length);
    const toBound = (value: string) =>
      /^["']\d{4}-\d\d-\d\d["']$/.test(value)
        ? `@${value.slice(1, -1)}`
        : value.replace(/^-[\d.]+$/, '($&)');
    return {
      message: 'PRQL checks a range with in: (amount | in 10..20).',
      span: spanOf(range),
      text: isPartOfMore(masked, range.index)
        ? null
        : replace(
            text,
            spanOf(range),
            `${range[2] ? '!' : ''}(${pick(range)} | in ${toBound(lower)}..${toBound(upper)})`,
          ),
    };
  }

  // The mask has no wildcards, so read the pattern from the text.
  const like = new RegExp(`${operand}(i?like)\\s+`, 'iu').exec(masked);
  if (like) {
    const at = like.index + like[0].length;
    const quoted = /^(["'])((?:(?!\1)[^\\])*)\1/.exec(text.slice(at));
    const span = { start: like.index, end: at + (quoted?.[0].length ?? 0) };
    const inner = quoted?.[2] ?? '';
    const plain = inner.replace(/^%|%$/g, '');
    const kind = `${inner.startsWith('%') ? 'ends_' : ''}${inner.endsWith('%') ? 'starts_' : ''}`;
    const name = { ends_: 'ends_with', starts_: 'starts_with', ends_starts_: 'contains' }[kind];
    const isSimple = name && plain && !/[%_]/.test(plain) && like[3].toLowerCase() === 'like';
    const call = isSimple
      ? `(${pick(like)} | text.${name} "${plain.replaceAll('"', '\\"')}")`
      : `s"${`{${pick(like)}} ${like[3].toUpperCase()} '${inner
          .replaceAll("'", "''")
          .replace(/[{}]/g, '$&$&')}'`.replaceAll('"', '\\"')}"`;
    return {
      message: 'PRQL has functions for this: text.contains, text.starts_with and text.ends_with.',
      span,
      text:
        quoted && !isPartOfMore(masked, like.index)
          ? replace(text, span, `${like[2] ? '!' : ''}${call}`)
          : null,
    };
  }

  const not = /(?<!\bis\s+)\bnot\s+(?!null\b)/i.exec(masked);
  if (not) {
    const after = not.index + not[0].length;
    const isWhole = /^(?:\(|[\w.`]+\s*(?:$|[)&|]))/.test(masked.slice(after));
    return {
      message: 'PRQL writes "not" as !.',
      span: { start: not.index, end: not.index + 3 },
      text: isWhole ? replace(text, spanOf(not), '!') : null,
    };
  }
  return null;
}

/** Calls and casts, such as `round(a, 2)` and `a::int`. */
function findCall(text: string, masked: string, context: SqlHabitContext): SqlHabit | null {
  const cast = new RegExp(`(?<![\\p{L}\\p{N}_.])(${COLUMN})::(\\w+)`, 'u').exec(masked);
  const castMessage = 'PRQL changes a type with as: (amount | as int).';
  if (cast) {
    const column = text.slice(cast.index, cast.index + cast[1].length);
    return {
      message: castMessage,
      span: spanOf(cast),
      text: replace(text, spanOf(cast), `(${column} | as ${cast[2]})`),
    };
  }

  // The innermost call first, as the others can contain it. But raw SQL has to take all of it.
  const calls = [...masked.matchAll(/(?<![\p{L}\p{N}_.])([a-z_]\w*)\(/giu)].filter(
    (call) => text[call.index] !== '`',
  );
  const isRaw = (name: string) => !isKnownFunction(name) && !SQL_FUNCTIONS.has(name);
  const ordered = [
    ...calls.filter((call) => isRaw(call[1].toLowerCase())),
    ...calls.filter((call) => !isRaw(call[1].toLowerCase())).reverse(),
  ];
  for (const call of ordered) {
    const open = call.index + call[0].length - 1;
    const close = findClosing(masked, open);
    const name = call[1].toLowerCase();
    if (close > 0 && !context.variables?.includes(call[1])) {
      const span = { start: call.index, end: close + 1 };
      const args = splitList(masked, open + 1, close).map((part) =>
        text.slice(part.start, part.end).trim(),
      );
      const written = writeCall(name, args, text.slice(open + 1, close));
      // A call with other parts around it needs parentheses.
      const isAlone =
        /(?:^\w+\s+|[={,(]\s*)$/.test(masked.slice(0, span.start)) &&
        /^\s*(?:$|[,})])/.test(masked.slice(span.end));
      if (written === null) {
        return {
          message: `PRQL has no ${name}, but an s-string can hold any SQL: s"${name}({column})".`,
          span,
          text: null,
        };
      }
      // `sum(a) / 2` is the sum of `(a) / 2`.
      const same = SAME_FUNCTIONS.has(name) && !isAlone ? `${name} ${wrap(args[0] ?? '')}` : null;
      const by = written ?? same;
      if (by) {
        const isWrapped = /^(?:\(|s")/.test(by) || isAlone;
        return {
          message: by.startsWith('s"')
            ? `PRQL has no ${name}, but an s-string can hold any SQL.`
            : `In PRQL, this is ${by}.`,
          span,
          text: replace(text, span, isWrapped ? by : `(${by})`),
        };
      }
    }
  }

  const bare = new RegExp(
    `(?<![\\p{L}\\p{N}_.])(${Object.keys(FUNCTIONS).join('|')})\\s+(?=[\\p{L}_\`(])`,
    'iu',
  ).exec(masked);
  if (bare) {
    const name = FUNCTIONS[bare[1].toLowerCase()];
    const span = { start: bare.index, end: bare.index + bare[1].length };
    return {
      message: `PRQL calls this function ${name}.`,
      span,
      text: replace(text, span, name),
    };
  }
  return null;
}

/** The call in PRQL. Undefined if it is fine, and null if nobody can say it for sure. */
function writeCall(name: string, args: string[], inner: string): string | null | undefined {
  if (name === 'cast') {
    const cast = /^([\s\S]+?)\s+as\s+(\w+)$/i.exec(inner.trim());
    return cast ? `(${cast[1]} | as ${cast[2]})` : null;
  }
  if (name === 'count') {
    if (inner.trim() === 'this') return undefined;
    if (!inner.trim() || inner.trim() === '*') return 'count this';
    const distinct = /^distinct\s+([\s\S]+)$/i.exec(inner.trim());
    if (distinct) return args.length === 1 ? `count_distinct ${wrap(distinct[1])}` : null;
    return writeRaw(name, inner);
  }
  if (name === 'coalesce' && args.length > 1) return `(${args.map(wrap).join(' ?? ')})`;
  if (name === 'round' && args.length > 0 && args.length < 3) {
    return `math.round ${wrap(args[1] ?? '0')} ${wrap(args[0])}`;
  }
  if (args.length === 1 && FUNCTIONS[name]) return `${FUNCTIONS[name]} ${wrap(args[0])}`;
  return isKnownFunction(name) ? undefined : writeRaw(name, inner);
}

const isKnownFunction = (name: string) =>
  SAME_FUNCTIONS.has(name) ||
  PRQL_REFERENCE.has(name) ||
  /^(?:in|case|and|or|not|as|func)$/.test(name);

const SQL_FUNCTIONS = new Set(['cast', 'count', 'coalesce', 'round', ...Object.keys(FUNCTIONS)]);

function writeRaw(name: string, inner: string): string | null {
  const sql = toRawSql(inner);
  return sql === null ? null : `s"${name}(${sql})"`;
}

const wrap = (value: string) =>
  new RegExp(`^(?:${COLUMN}|[\\d.]+|"[^"]*"|'[^']*'|\\([^()]*\\))$`, 'u').test(value)
    ? value
    : `(${value})`;

/** `derive x = sum a` takes `a` for an argument of derive. */
function findBareCall(text: string, masked: string): SqlHabit | null {
  const match = new RegExp(
    `^(select|derive|aggregate)\\s+(?!\\{)(?:${NAME}\\s*=\\s*)?(?!case\\b)[a-z_][\\w.]*\\s+[\\p{L}\\p{N}_"'\`(]`,
    'u',
  ).exec(masked);
  if (!match) return null;
  const start = match[1].length;
  return {
    message: `A function needs braces around it here: ${match[1]} {total = sum amount}.`,
    span: { start: start + 1, end: text.length },
    text: `${match[1]} {${text.slice(start).trim()}}`,
  };
}

/** The first habit in the text of a step. */
export function findSqlHabit(text: string, context: SqlHabitContext = {}): SqlHabit | null {
  // Nobody types that much by hand, and the rules read the text again and again.
  if (text.length > 20_000) return null;
  const masked = maskPrqlText(text);
  if (masked.length !== text.length) return null;
  for (const find of [findStep, findCase, findAlias, findCondition, findCall, findBareCall]) {
    const habit = find(text, masked, context);
    if (habit) return habit;
  }
  return null;
}
