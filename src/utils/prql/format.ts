import { compilePrqlSource, formatPrqlSource, PrqlBindings, PrqlResult } from './compiler';
import { maskPrqlText } from './fixes';
import { getPrqlComments, getPrqlStatements, hasPrqlComments } from './pipeline';

/** The numbers as they are written, without the ones in strings and names. */
const getNumbers = (text: string) =>
  maskPrqlText(text).match(/(?<![\p{L}\p{N}_.])\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?/giu) ?? [];

/**
 * Formats a query and keeps what the compiler would change. It drops comments,
 * and it writes 1e10 and 1.0 in another way. So every step is formatted by
 * itself, and a step that would suffer stays as it is.
 */
export function formatPrqlWithComments(bindings: PrqlBindings, source: string): PrqlResult {
  const whole = formatPrqlSource(bindings, source);
  if (!whole.ok) return whole;

  let result = '';
  let position = 0;
  for (const { start, end } of getPrqlStatements(source)) {
    result += formatGap(source.slice(position, start), position === 0);
    const text = source.slice(start, end);
    const formatted = hasPrqlComments(text) ? null : formatPrqlSource(bindings, text);
    const isKept =
      formatted?.ok && getNumbers(formatted.output).join(' ') === getNumbers(text).join(' ');
    result += isKept ? formatted.output.trim() : text;
    position = end;
  }
  const end = formatGap(`${source.slice(position)}\n`, false).trimEnd();
  const output = `${result}${end}\n`;

  // Whatever happens, never lose a comment and never change the query.
  const isSame =
    getPrqlComments(output).join('\n') === getPrqlComments(source).join('\n') &&
    getSql(bindings, output) === getSql(bindings, source);
  return { ok: true, output: isSame ? output : source };
}

function getSql(bindings: PrqlBindings, source: string): string | null {
  const result = compilePrqlSource(bindings, source);
  // Half of a query, or one for tables that do not exist, can be formatted too.
  return result.ok ? result.output : null;
}

/** What is between two steps: pipes, line breaks and comments. */
function formatGap(gap: string, isStart: boolean): string {
  const [sameLine, ...lines] = gap.split('\n');
  const comment = (line: string) => /#.*$/.exec(line)?.[0].trimEnd() ?? '';

  const trailing = comment(sameLine);
  let result = '';
  if (trailing) result = isStart ? trailing : ` ${trailing}`;
  if (lines.length === 0) return isStart ? '' : `${result}\n`;

  let blankLines = 0;
  for (const line of lines.slice(0, -1)) {
    const text = comment(line);
    if (text) {
      result += `${'\n'.repeat(1 + Math.min(blankLines, 1))}${text}`;
      blankLines = 0;
    } else {
      blankLines += 1;
    }
  }
  const text = `${result}${'\n'.repeat(1 + Math.min(blankLines, 1))}`;
  return isStart ? text.replace(/^\n+/, '') : text;
}
