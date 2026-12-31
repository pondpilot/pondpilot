/**
 * Finds the steps of a PRQL query without the compiler, so that it also works
 * while the query is incomplete.
 */

export type PrqlStep = {
  start: number;
  end: number;
  /** The first word, such as `from` or `filter`. */
  name: string;
};

export type PrqlRange = { start: number; end: number };

export type PrqlPipeline = {
  steps: PrqlStep[];
  /**
   * What the compiler must not see together with this pipeline. PRQL has one
   * query per file, so the other queries of a script have to go.
   */
  hidden: PrqlRange[];
  /**
   * For `let name = (...)`: everything around the steps, which has to go for
   * the pipeline to become the main one.
   */
  declaration?: { start: number; bodyStart: number; end: number };
  /** `into name` follows, so it defines a name like `let`, and has no result. */
  isDefinition?: boolean;
};

/** One of the queries in a script. */
export type PrqlScriptQuery = PrqlRange & {
  /**
   * The query as the compiler takes it, with the names that are defined above
   * it. All positions are the same as in the script.
   */
  text: string;
};

type Token = {
  kind: 'word' | 'open' | 'close' | 'pipe' | 'semicolon' | 'newline' | 'comment' | 'other';
  start: number;
  end: number;
  text: string;
};

const PREFIX = String.raw`(?:(?<![\p{L}\p{N}_])[a-z])?`;
/** Strings and quoted names. While somebody types, the last one may have no end. */
const QUOTED = [
  // Raw strings have no escapes: r"C:\" is complete.
  String.raw`(?<![\p{L}\p{N}_])r(?:"[^"]*"|'[^']*')`,
  String.raw`${PREFIX}"""(?:\\[\s\S]|(?!""")[^\\])*(?:"""|$)`,
  String.raw`${PREFIX}'''(?:\\[\s\S]|(?!''')[^\\])*(?:'''|$)`,
  String.raw`${PREFIX}"(?:\\[\s\S]|[^"\\])*"`,
  String.raw`${PREFIX}'(?:\\[\s\S]|[^'\\])*'`,
  '`[^`]*`',
  `${PREFIX}["'\`][^\\n]*`,
].join('|');

/** Everything in which a character means nothing for PRQL: strings, quoted names, comments. */
export const PRQL_OPAQUE_TEXT = new RegExp(`#[^\\n]*|${QUOTED}`, 'gu');

/** The text with the same length, but nothing left in strings, names and comments. */
export const maskPrqlText = (text: string): string =>
  text.replace(PRQL_OPAQUE_TEXT, (part) =>
    part.replace(/[^\n]/g, part.startsWith('#') ? ' ' : 'x'),
  );

const TOKEN = new RegExp(
  [
    String.raw`(?<comment>#[^\n]*)`,
    String.raw`(?<newline>\r?\n)`,
    `(?<string>${QUOTED})`,
    String.raw`(?<word>[\p{L}_][\p{L}\p{N}_]*)`,
    String.raw`(?<open>[([{])|(?<close>[)\]}])|(?<pipe>\|\|?)|(?<other>[^\s])`,
  ].join('|'),
  'gu',
);

/** All steps of the language, also the ones that do not compile for DuckDB. */
export const PRQL_TRANSFORMS = new Set([
  ...['from', 'select', 'derive', 'filter', 'sort', 'take', 'group', 'aggregate', 'join'],
  ...['window', 'append', 'remove', 'intersect', 'loop', 'into'],
]);

const FROM = new Set(['from', 'from_text']);
const DECLARATIONS = new Set(['prql', 'let', 'into', 'module', 'type', 'import']);

function tokenize(source: string): Token[] {
  return Array.from(source.matchAll(TOKEN), (match) => {
    const groups = match.groups!;
    let kind: Token['kind'] = 'other';
    if (groups.comment !== undefined) kind = 'comment';
    else if (groups.newline !== undefined) kind = 'newline';
    else if (groups.word !== undefined) kind = 'word';
    else if (groups.open !== undefined) kind = 'open';
    else if (groups.close !== undefined) kind = 'close';
    else if (match[0] === '|') kind = 'pipe';
    else if (match[0] === ';') kind = 'semicolon';
    return { kind, start: match.index, end: match.index + match[0].length, text: match[0] };
  });
}

export const getPrqlComments = (source: string): string[] =>
  tokenize(source)
    .filter((token) => token.kind === 'comment')
    .map((token) => token.text.trimEnd());

export const hasPrqlComments = (source: string): boolean => getPrqlComments(source).length > 0;

type StepPart = { step: PrqlStep; tokens: Token[]; piped: boolean; startsQuery: boolean };

/** Splits tokens at newlines, pipes and semicolons outside of brackets. A `\` joins lines. */
function splitSteps(tokens: Token[], restarts = new Set<Token>()): StepPart[] {
  const result: StepPart[] = [];
  let current: Token[] = [];
  let depth = 0;
  let piped = false;
  let startsQuery = false;

  const finish = () => {
    if (current.length > 0) {
      result.push({
        step: { start: current[0].start, end: current.at(-1)!.end, name: current[0].text },
        tokens: current,
        piped,
        startsQuery,
      });
      startsQuery = false;
    }
    current = [];
    piped = false;
  };

  for (const token of tokens) {
    if (restarts.has(token)) {
      depth = 0;
      finish();
      startsQuery = true;
    }
    if (depth === 0 && ['newline', 'pipe', 'semicolon'].includes(token.kind)) {
      finish();
      piped = token.kind === 'pipe';
      if (token.kind === 'semicolon') startsQuery = true;
    } else if (token.kind !== 'newline' && token.kind !== 'comment') {
      if (current.length === 0 && token.text === '\\' && result.length > 0 && !startsQuery) {
        const previous = result.pop()!;
        ({ piped, startsQuery } = previous);
        current = previous.tokens;
      } else {
        current.push(token);
      }
      if (token.kind === 'open') depth += 1;
      if (token.kind === 'close') depth = Math.max(0, depth - 1);
    }
  }
  finish();
  return result;
}

const STARTS = new Set(['from', 'from_text', 'let', 'prql']);

/**
 * While somebody types, a bracket can have no end yet. That must not swallow the
 * queries below: they go on at the next one that starts a line behind an empty
 * line. Returns the first token of each.
 */
function findRestarts(tokens: Token[]): Set<Token> {
  const restarts = new Set<Token>();
  const isStart = (token: Token, index: number) => {
    if (token.kind !== 'word' || !STARTS.has(token.text)) return false;
    // It is the first thing in its line. Comments right above belong to it.
    let at = index - 1;
    if (tokens[at]?.kind !== 'newline' || tokens[at].end !== token.start) return false;
    while (tokens[at - 1]?.kind === 'comment') {
      if (tokens[at - 2]?.kind !== 'newline') return false;
      at -= 2;
    }
    return tokens[at - 1]?.kind === 'newline';
  };

  let from = 0;
  while (from < tokens.length) {
    const open: number[] = [];
    for (let index = from; index < tokens.length; index += 1) {
      if (tokens[index].kind === 'open') open.push(index);
      if (tokens[index].kind === 'close') open.pop();
    }
    if (open.length === 0) break;
    const next = tokens.findIndex((token, index) => index > open[0] && isStart(token, index));
    if (next < 0) break;
    restarts.add(tokens[next]);
    from = next;
  }
  return restarts;
}

function readParts(source: string): StepPart[] {
  const tokens = tokenize(source);
  return splitSteps(tokens, findRestarts(tokens));
}

/** All steps and declarations at the top level, in the order of the text. */
export const getPrqlStatements = (source: string): PrqlStep[] =>
  readParts(source).map(({ step }) => step);

/** The semicolons behind queries and definitions, which PRQL itself does not know. */
function findSemicolons(source: string): PrqlRange[] {
  const tokens = tokenize(source);
  const restarts = findRestarts(tokens);
  let depth = 0;
  return tokens.filter((token) => {
    if (restarts.has(token)) depth = 0;
    if (token.kind === 'open') depth += 1;
    if (token.kind === 'close') depth = Math.max(0, depth - 1);
    return token.kind === 'semicolon' && depth === 0;
  });
}

const isResult = ({ declaration, isDefinition }: PrqlPipeline) => !declaration && !isDefinition;

const toRange = ({ steps }: PrqlPipeline): PrqlRange => ({
  start: steps[0].start,
  end: steps.at(-1)!.end,
});

type PrqlDefinedName = PrqlRange & { name: string };

/**
 * PRQL takes a name only once. A query further down can define it again, as when
 * somebody pastes a query to change it. The new one then takes the place of the
 * old one, unless a definition in between still uses that.
 */
function findReplaced(
  source: string,
  definitions: PrqlDefinedName[],
  results: PrqlRange[],
): PrqlRange[] {
  return definitions.filter(({ name, end }, index) => {
    const next = definitions.findIndex((other, at) => at > index && other.name === name);
    if (next < 0) return false;
    const isInOtherQuery = results.some(
      (result) => result.start >= end && result.end <= definitions[next].start,
    );
    const isUsed = definitions.slice(index + 1, next + 1).some((definition) => {
      const text = maskPrqlText(source.slice(definition.start, definition.end));
      const uses = text.match(/[\p{L}_][\p{L}\p{N}_]*/gu)!.filter((word) => word === name);
      return uses.length > (definition.name === name ? 1 : 0);
    });
    return isInOtherQuery && !isUsed;
  });
}

/**
 * The pipelines of all queries and definitions, in the order of the text. A
 * query ends where the next one starts with `from`, at a semicolon, or at a
 * definition.
 */
export function parsePrqlPipelines(source: string): PrqlPipeline[] {
  const pipelines: PrqlPipeline[] = [];
  const names = new Set<string>();
  const definitions: PrqlDefinedName[] = [];
  const headers: PrqlRange[] = [];
  let main: PrqlPipeline | null = null;
  let previous = '';

  for (const { step, tokens, piped, startsQuery } of readParts(source)) {
    // `let x = from a | take 1` goes on behind the pipe.
    const continuesDeclaration = piped && DECLARATIONS.has(previous);
    if (step.name === 'into' && main) {
      main.isDefinition = true;
      if (tokens[1]) {
        names.add(tokens[1].text);
        definitions.push({ name: tokens[1].text, start: main.steps[0].start, end: step.end });
      }
      main = null;
    } else if (DECLARATIONS.has(step.name) && !piped) {
      main = null;
      const equals = tokens.findIndex((token) => token.text === '=');
      const open = tokens[equals + 1];
      const close = tokens.at(-1);
      if (step.name === 'prql') headers.push(step);
      if (step.name === 'let' && tokens[1]) {
        names.add(tokens[1].text);
        definitions.push({ name: tokens[1].text, start: step.start, end: step.end });
      }
      if (step.name === 'let' && equals > 0 && open?.text === '(') {
        const closed = close?.text === ')' && close !== open;
        const body = tokens.slice(equals + 2, closed ? -1 : undefined);
        pipelines.push({
          // Newlines inside brackets separate steps as well, but the outer
          // split has dropped them. Read the body again.
          steps: body.length
            ? splitSteps(
                tokenize(source.slice(0, body.at(-1)!.end)).filter((t) => t.start >= open.end),
              ).map((part) => part.step)
            : [],
          hidden: [],
          declaration: { start: step.start, bodyStart: open.end, end: step.end },
        });
      }
    } else if (!continuesDeclaration) {
      // Without a `from` before it, this one is only in the wrong place.
      const isComplete = main?.steps.some(
        ({ name }, index) => FROM.has(name) || (index === 0 && names.has(name)),
      );
      if (!main || startsQuery || (FROM.has(step.name) && !piped && isComplete)) {
        main = { steps: [], hidden: [] };
        pipelines.push(main);
      }
      main.steps.push(step);
    }
    if (!continuesDeclaration) previous = step.name;
  }

  const found = pipelines.filter((pipeline) => pipeline.steps.length > 0);
  const hidden = findSemicolons(source);
  const results = found.filter(isResult).map(toRange);
  // Only the first line of a text can be a header. Others come from pasted queries.
  hidden.push(...headers.filter(({ start }) => results.some((result) => result.start < start)));
  for (const pipeline of found) {
    const { start } = pipeline.declaration ?? toRange(pipeline);
    const above = definitions.filter((definition) => definition.end <= start);
    pipeline.hidden = [
      ...hidden,
      ...results.filter((result) => result.start < start),
      ...findReplaced(source, above, results),
    ];
  }
  return found;
}

/**
 * The text with the same length and lines, but without these ranges. A semicolon
 * becomes a new line, which is what separates definitions in PRQL.
 */
function hide(text: string, ranges: PrqlRange[]): string {
  let result = '';
  let position = 0;
  for (const { start, end } of [...ranges].sort((left, right) => left.start - right.start)) {
    if (start >= text.length) break;
    if (start >= position) {
      const part = text.slice(start, end);
      result += text.slice(position, start) + (part === ';' ? '\n' : part.replace(/[^\n]/g, ' '));
      position = start + part.length;
    }
  }
  return result + text.slice(position);
}

/** The queries of a script, or the whole text if there is none in it. */
export function getPrqlQueries(source: string): PrqlScriptQuery[] {
  const queries = parsePrqlPipelines(source).filter(isResult);
  if (queries.length === 0) {
    return [{ start: 0, end: source.length, text: hide(source, findSemicolons(source)) }];
  }
  return queries.map((pipeline, index) => {
    const range = toRange(pipeline);
    const text = hide(source.slice(0, range.end), pipeline.hidden);
    if (index < queries.length - 1) return { ...range, text };
    // The compiler has to see the definitions at the end once as well, unless
    // they are for a query that somebody is still writing.
    const rest = hide(source, pipeline.hidden).slice(range.end);
    const above = maskPrqlText(text);
    const isNew = Array.from(maskPrqlText(rest).matchAll(/^\s*let\s+([\p{L}\p{N}_]+)/gmu)).every(
      ([, name]) => !new RegExp(`(?:let|into)\\s+${name}(?![\\p{L}\\p{N}_])`, 'u').test(above),
    );
    return { ...range, text: isNew ? text + rest : text };
  });
}

/** Which of the queries the offset belongs to. A definition belongs to the ones below it. */
export function findPrqlQuery(source: string, queries: PrqlScriptQuery[], offset: number): number {
  const pipeline = findPrqlStep(source, offset)?.pipeline;
  if (!pipeline) return 0;
  const { start } = toRange(pipeline);
  const index = queries.findIndex((query) =>
    isResult(pipeline) ? query.start === start : query.start > start,
  );
  return index < 0 ? queries.length - 1 : index;
}

/** What is defined above the query, or above the definition, at the offset. */
export function getPrqlDefinitions(source: string, offset: number): string {
  const pipeline = findPrqlStep(source, offset)?.pipeline;
  if (!pipeline) return '';
  const start = pipeline.declaration?.start ?? pipeline.steps[0].start;
  return hide(source.slice(0, start), pipeline.hidden);
}

/** The step is the last one of a query, so it has the result. */
export const isPrqlResult = ({ pipeline, index }: PrqlStepPosition): boolean =>
  isResult(pipeline) && index === pipeline.steps.length - 1;

export type PrqlStepPosition = { pipeline: PrqlPipeline; index: number };

/** The step at the offset, or the last one before it. */
export function findPrqlStep(source: string, offset: number): PrqlStepPosition | null {
  let found: PrqlStepPosition | null = null;
  for (const pipeline of parsePrqlPipelines(source)) {
    pipeline.steps.forEach((step, index) => {
      if (!found || step.start <= offset) found = { pipeline, index };
    });
  }
  return found;
}

/**
 * The query with everything after a step removed. Positions stay the same, as
 * spaces replace the queries above it and the frame of a `let` around it.
 */
export function getPrqlUpToStep(source: string, { pipeline, index }: PrqlStepPosition): string {
  const { declaration, steps, hidden } = pipeline;
  const { end } = steps[index];
  const frame = declaration ? [{ start: declaration.start, end: declaration.bodyStart }] : [];
  return hide(source.slice(0, end), [...hidden, ...frame]);
}

export type PrqlSelection = {
  /** Only the selected steps, with the ones that they build on. */
  text: string;
  last: PrqlStep;
};

/**
 * What to run for a selection. A step only makes sense together with the ones
 * before it, so each selected query runs up to its last selected step.
 */
export function getPrqlSelection(source: string, start: number, end: number): PrqlSelection | null {
  const selected = parsePrqlPipelines(source).flatMap((pipeline): PrqlStepPosition[] => {
    const index = pipeline.steps.findLastIndex((step) => step.start < end && step.end > start);
    return index < 0 ? [] : [{ pipeline, index }];
  });
  const queries = selected.filter(({ pipeline }) => isResult(pipeline));
  // Definitions have no result of their own next to one that uses them.
  const last = queries.at(-1) ?? selected.at(-1) ?? findPrqlStep(source, start);
  if (!last) return null;

  const { steps, hidden } = last.pipeline;
  if (queries.length < 2) return { text: getPrqlUpToStep(source, last), last: steps[last.index] };

  const kept = new Map(
    queries.map(({ pipeline, index }) => [pipeline.steps[0].start, pipeline.steps[index].end]),
  );
  const ranges = hidden.flatMap((range) => {
    const keptEnd = kept.get(range.start);
    if (source[range.start] === ';') return [];
    return keptEnd === undefined ? [range] : [{ start: keptEnd, end: range.end }];
  });
  return { text: hide(source.slice(0, steps[last.index].end), ranges), last: steps[last.index] };
}
