import { compilePrqlSource, formatPrqlSource, PrqlBindings, PrqlResult } from './compiler';
import { getPrqlComments, getPrqlStatements, hasPrqlComments } from './pipeline';

/**
 * Formats a query and keeps its comments, which the compiler would drop: every
 * step is formatted by itself, and a step with a comment inside stays as it is.
 */
export function formatPrqlWithComments(bindings: PrqlBindings, source: string): PrqlResult {
  const whole = formatPrqlSource(bindings, source);
  if (!whole.ok || !hasPrqlComments(source)) return whole;

  let result = '';
  let position = 0;
  for (const { start, end } of getPrqlStatements(source)) {
    result += formatGap(source.slice(position, start), position === 0);
    const text = source.slice(start, end);
    const formatted = hasPrqlComments(text) ? null : formatPrqlSource(bindings, text);
    result += formatted?.ok ? formatted.output.trim() : text;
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
