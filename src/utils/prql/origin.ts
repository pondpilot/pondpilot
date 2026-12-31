import { maskPrqlText } from './fixes';
import { findPrqlStep, PrqlPipeline, PrqlStep } from './pipeline';

export type PrqlDefinition = {
  name: string;
  /** Without line breaks. */
  expression: string;
  line: number;
};

const NAME = '(?:[\\p{L}_][\\p{L}\\p{N}_]*|`[^`\\n]*`)';
const ASSIGNMENT = new RegExp(`(${NAME})\\s*=(?![=>])`, 'gu');
const DEFINING_STEPS = new Set(['derive', 'select', 'aggregate', 'group', 'window']);

const unquote = (name: string) => name.replaceAll('`', '');

export type PrqlToken = {
  /** `o.amount` or `math.round`, without quotes. */
  text: string;
  /** Without the table in front of it. */
  name: string;
  start: number;
  end: number;
};

/** The name at the offset, or null in a string, a comment or between names. */
export function findPrqlName(source: string, offset: number): PrqlToken | null {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  // Quoted names are the only opaque part that this is about.
  const masked = maskPrqlText(source);
  const names = new RegExp(`${NAME}(?:\\.${NAME})*`, 'gu');
  names.lastIndex = lineStart;
  for (let match = names.exec(source); match; match = names.exec(source)) {
    if (match.index > offset) return null;
    const end = match.index + match[0].length;
    if (end >= offset) {
      const isQuoted = match[0].includes('`');
      const isHidden = masked.slice(match.index, end) !== match[0];
      if (isHidden && !isQuoted) return null;
      const parts = match[0].match(new RegExp(NAME, 'gu'))!;
      return {
        text: unquote(match[0]),
        name: unquote(parts.at(-1)!),
        start: match.index,
        end,
      };
    }
  }
  return null;
}

/** The names that a step gives to values. */
export function getAssignments(source: string, step: PrqlStep): PrqlDefinition[] {
  if (!DEFINING_STEPS.has(step.name)) return [];
  const text = source.slice(step.start, step.end);
  const masked = maskPrqlText(text);

  return Array.from(text.matchAll(ASSIGNMENT)).flatMap((match) => {
    // `=` in a string or a comment.
    if (masked[match.index + match[0].length - 1] !== '=') return [];
    const from = match.index + match[0].length;
    let depth = 0;
    let end = from;
    for (; end < masked.length; end += 1) {
      const character = masked[end];
      if ('([{'.includes(character)) depth += 1;
      if (')]}'.includes(character)) {
        if (depth === 0) break;
        depth -= 1;
      }
      if (depth === 0 && (character === ',' || (character === '|' && masked[end + 1] !== '|'))) {
        if (character === '|' && masked[end - 1] === '|') continue;
        break;
      }
    }
    return [
      {
        name: unquote(match[1]),
        expression: text.slice(from, end).trim().replace(/\s+/g, ' '),
        line: source.slice(0, step.start + match.index).split('\n').length,
      },
    ];
  });
}

const MAX_DEFINITIONS = 6;

/**
 * How a column came to be: its definition, then the definitions of the names in
 * it, and so on. Empty for a column that comes from a table.
 */
export function findPrqlOrigin(
  source: string,
  pipeline: PrqlPipeline,
  stepIndex: number,
  name: string,
): PrqlDefinition[] {
  const found: PrqlDefinition[] = [];
  const seen = new Set<string>();

  const search = (wanted: string, fromIndex: number): void => {
    for (let index = fromIndex; index >= 0; index -= 1) {
      const definition = getAssignments(source, pipeline.steps[index]).find(
        (candidate) => candidate.name === wanted,
      );
      if (definition) {
        const key = `${definition.line}:${definition.name}`;
        if (seen.has(key) || found.length >= MAX_DEFINITIONS) return;
        seen.add(key);
        found.push(definition);
        const names = maskPrqlText(definition.expression).matchAll(
          /[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*/gu,
        );
        for (const [used] of names) search(used.split('.').at(-1)!, index - 1);
        return;
      }
    }
  };
  search(name, stepIndex);
  return found;
}

/** The step around the offset, as long as the offset is really in it. */
export function findStepAt(source: string, offset: number) {
  const position = findPrqlStep(source, offset);
  const step = position?.pipeline.steps[position.index];
  return step && offset >= step.start && offset <= step.end ? { ...position!, step } : null;
}
