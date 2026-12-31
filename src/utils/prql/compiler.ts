/**
 * Thin layer over the PRQL compiler. It has no dependency on the worker or on
 * how the WASM module is loaded.
 */

import { getPrqlUpToStep, parsePrqlPipelines } from './pipeline';

export type PrqlError = {
  message: string;
  hints: string[];
  /** UTF-16 offsets into the source, or null if the compiler gave no position. */
  span: { start: number; end: number } | null;
};

export type PrqlResult = { ok: true; output: string } | { ok: false; errors: PrqlError[] };

export interface PrqlBindings {
  compile: (source: string) => string | undefined;
  parse: (source: string) => string | undefined;
  print: (tree: string) => string | undefined;
}

/**
 * How to compile for DuckDB. The formatter of the compiler takes a backslash for
 * an escape, and then changes texts: after 'C:\\' it turned 'a,b  c' into ' a,
 * b c '. So the SQL that runs must never be formatted.
 */
export const PRQL_COMPILE_OPTIONS = {
  target: 'sql.duckdb',
  signature_comment: false,
  format: false,
};

/**
 * The compiler panicked. A WASM module does not survive that: every later call
 * fails as well, so the caller has to load it again.
 */
export class PrqlCrashError extends Error {
  constructor(cause: unknown) {
    super('The PRQL compiler crashed');
    this.name = 'PrqlCrashError';
    this.cause = cause;
  }
}

type RawError = { reason?: string; hints?: string[]; span?: string | null };

const encoder = new TextEncoder();

/**
 * The compiler reports byte offsets and crashes when one is larger than the
 * number of characters (PRQL #6377, fixed after 0.13.14). It gets a copy to
 * check first, in which every special character is replaced by ASCII of the
 * same byte length. Each character has a replacement of its own, so different
 * names stay different.
 */
function maskSpecialCharacters(source: string): {
  masked: string;
  unmask: (text: string) => string;
} {
  const originals = new Map<string, string>();
  const replacements = new Map<string, string>();

  const masked = source.replace(/[^\0-\x7f]/gu, (character) => {
    const known = replacements.get(character);
    if (known) return known;

    const { length } = encoder.encode(character);
    let index = replacements.size;
    let replacement: string;
    do {
      replacement = `Z${index.toString(36).toUpperCase()}`.padEnd(length, 'Z').slice(0, length);
      index += 1;
    } while (originals.has(replacement) || source.includes(replacement));

    replacements.set(character, replacement);
    originals.set(replacement, character);
    return replacement;
  });

  return {
    masked,
    unmask: (text) => {
      let result = text;
      for (const [replacement, character] of originals) {
        result = result.replaceAll(replacement, character);
      }
      return result;
    },
  };
}

function byteToUtf16Offset(source: string, byteOffset: number): number {
  let bytes = 0;
  let offset = 0;
  for (const character of source) {
    if (bytes >= byteOffset) break;
    bytes += encoder.encode(character).length;
    offset += character.length;
  }
  return offset;
}

function toPrqlError(raw: RawError, source: string, unmask: (text: string) => string): PrqlError {
  const [, file, start, end] = /^(\d+):(\d+)-(\d+)$/.exec(raw.span ?? '') ?? [];

  // File 0 is the standard library. The compiler points there and asks for a
  // bug report when a call does not resolve, mostly because of a typo.
  if (file === '0') {
    return {
      message: 'PRQL could not resolve this query. Check the names of functions and arguments.',
      hints: [],
      span: null,
    };
  }

  const span = file
    ? {
        start: byteToUtf16Offset(source, Number(start)),
        end: byteToUtf16Offset(source, Number(end)),
      }
    : null;

  // The compiler blames the whole text if something is missing at its end.
  const textEnd = source.trimEnd().length;
  if (span && span.start === 0 && span.end >= textEnd) {
    span.start = source.slice(0, textEnd).search(/\S+$/);
    span.end = textEnd;
  }

  return {
    message: unmask(raw.reason ?? 'Unknown PRQL error'),
    hints: (raw.hints ?? []).map(unmask),
    span,
  };
}

function call(
  run: (source: string) => string | undefined,
  input: string,
  source: string,
  unmask: (text: string) => string,
): PrqlResult {
  try {
    return { ok: true, output: run(input) ?? '' };
  } catch (error) {
    let errors: RawError[] | undefined;
    try {
      errors = JSON.parse((error as Error).message).inner;
    } catch {
      // Not a compiler message.
    }
    if (!Array.isArray(errors) || errors.length === 0) {
      throw new PrqlCrashError(error);
    }
    return { ok: false, errors: errors.map((raw) => toPrqlError(raw, source, unmask)) };
  }
}

function checked(run: (source: string) => string | undefined, source: string): PrqlResult {
  const { masked, unmask } = maskSpecialCharacters(source);
  if (masked !== source) {
    const check = call(run, masked, source, unmask);
    if (!check.ok) return check;
  }
  return call(run, source, source, (text) => text);
}

/** The first step with which the query stops compiling. */
function findFailingStep(bindings: PrqlBindings, source: string): PrqlError['span'] {
  for (const pipeline of parsePrqlPipelines(source)) {
    for (const [index, { start, end }] of pipeline.steps.entries()) {
      const part = getPrqlUpToStep(source, { pipeline, index });
      if (!checked(bindings.compile, part).ok) return { start, end };
    }
  }
  return null;
}

export function compilePrqlSource(bindings: PrqlBindings, source: string): PrqlResult {
  const result = checked(bindings.compile, source);
  if (!result.ok && source.trim() && !result.errors[0].span) {
    result.errors[0].span = findFailingStep(bindings, source);
  }
  return result;
}

export function formatPrqlSource(bindings: PrqlBindings, source: string): PrqlResult {
  const tree = checked(bindings.parse, source);
  return tree.ok ? call(bindings.print, tree.output, source, (text) => text) : tree;
}

/** The error as sentences, with its line. */
export function describePrqlError(source: string, { message, hints, span }: PrqlError): string {
  const text = [message, ...hints]
    .map((part) => part.trim().replace(/\.$/, ''))
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('. ');
  const line = span && source.slice(0, span.start).split('\n').length;
  return line ? `Line ${line}: ${text}.` : `${text}.`;
}
