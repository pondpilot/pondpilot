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

export type PrqlPipeline = {
  steps: PrqlStep[];
  /**
   * For `let name = (...)`: everything around the steps, which has to go for
   * the pipeline to become the main one.
   */
  declaration?: { start: number; bodyStart: number; end: number };
};

type Token = {
  kind: 'word' | 'open' | 'close' | 'pipe' | 'newline' | 'comment' | 'other';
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
    return { kind, start: match.index, end: match.index + match[0].length, text: match[0] };
  });
}

export const getPrqlComments = (source: string): string[] =>
  tokenize(source)
    .filter((token) => token.kind === 'comment')
    .map((token) => token.text.trimEnd());

export const hasPrqlComments = (source: string): boolean => getPrqlComments(source).length > 0;

/** Splits tokens at newlines and pipes outside of brackets. A `\` joins lines. */
function splitSteps(tokens: Token[]): { step: PrqlStep; tokens: Token[]; piped: boolean }[] {
  const result: { step: PrqlStep; tokens: Token[]; piped: boolean }[] = [];
  let current: Token[] = [];
  let depth = 0;
  let piped = false;

  const finish = () => {
    if (current.length > 0) {
      result.push({
        step: { start: current[0].start, end: current.at(-1)!.end, name: current[0].text },
        tokens: current,
        piped,
      });
    }
    current = [];
    piped = false;
  };

  for (const token of tokens) {
    if (depth === 0 && (token.kind === 'newline' || token.kind === 'pipe')) {
      finish();
      piped = token.kind === 'pipe';
    } else if (token.kind !== 'newline' && token.kind !== 'comment') {
      if (current.length === 0 && token.text === '\\' && result.length > 0) {
        const previous = result.pop()!;
        current = previous.tokens;
        piped = previous.piped;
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

/** All steps and declarations at the top level, in the order of the text. */
export const getPrqlStatements = (source: string): PrqlStep[] =>
  splitSteps(tokenize(source)).map(({ step }) => step);

export function parsePrqlPipelines(source: string): PrqlPipeline[] {
  const pipelines: PrqlPipeline[] = [];
  let main: PrqlPipeline | null = null;
  let previous = '';

  for (const { step, tokens, piped } of splitSteps(tokenize(source))) {
    // `let x = from a | take 1` goes on behind the pipe.
    const continuesDeclaration = piped && DECLARATIONS.has(previous);
    if (DECLARATIONS.has(step.name) && !piped) {
      main = null;
      const equals = tokens.findIndex((token) => token.text === '=');
      const open = tokens[equals + 1];
      const close = tokens.at(-1);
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
          declaration: { start: step.start, bodyStart: open.end, end: step.end },
        });
      }
    } else if (!continuesDeclaration) {
      if (!main) {
        main = { steps: [] };
        pipelines.push(main);
      }
      main.steps.push(step);
    }
    if (!continuesDeclaration) previous = step.name;
  }

  return pipelines.filter((pipeline) => pipeline.steps.length > 0);
}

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
 * the frame of a `let` around it is replaced by spaces.
 */
export function getPrqlUpToStep(source: string, { pipeline, index }: PrqlStepPosition): string {
  const { declaration, steps } = pipeline;
  const { end } = steps[index];
  if (!declaration) return source.slice(0, end);

  const frame = source.slice(declaration.start, declaration.bodyStart).replace(/[^\n]/g, ' ');
  return source.slice(0, declaration.start) + frame + source.slice(declaration.bodyStart, end);
}
