/**
 * A parsed DuckDB logical type, as printed by `DESCRIBE` (`column_type`).
 *
 * Only the nesting structure is modelled. Every non-nested type, including
 * parameterised ones such as `DECIMAL(18,2)` or `ENUM('a', 'b')`, is a
 * `scalar` that keeps its original text.
 */
export type DuckDBTypeNode =
  | { kind: 'scalar'; name: string }
  | { kind: 'list'; child: DuckDBTypeNode }
  | { kind: 'array'; child: DuckDBTypeNode; size: number }
  | { kind: 'struct'; fields: DuckDBStructField[] }
  | { kind: 'map'; key: DuckDBTypeNode; value: DuckDBTypeNode }
  | { kind: 'union'; members: DuckDBStructField[] };

/**
 * A STRUCT field or UNION member. `name` is null for the fields of an unnamed
 * struct (e.g. the result of `row(1, 2)`, printed as `STRUCT(INTEGER, INTEGER)`).
 */
export interface DuckDBStructField {
  name: string | null;
  type: DuckDBTypeNode;
}

/**
 * Types that DuckDB prints with spaces at the top level. A struct entry that is
 * exactly one of these is a type, not a `name type` pair.
 */
const MULTI_WORD_TYPE_RE = /^(TIMESTAMP|TIME) WITH TIME ZONE(\[\d*\])*$/i;

const NESTED_TYPE_RE = /^(STRUCT|MAP|UNION)\s*\(([\s\S]*)\)$/i;

/**
 * Walks `text` and calls `visit` for every character outside double-quoted
 * identifiers, single-quoted literals and parentheses (depth 0). Returning true
 * from `visit` stops the walk. Throws on unbalanced quotes or parentheses.
 */
function walkTopLevel(text: string, visit: (char: string, index: number) => boolean | void): void {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'") {
      // Quoted identifier or literal; a doubled quote is an escaped quote.
      let j = i + 1;
      for (;;) {
        if (j >= text.length) {
          throw new Error(`Unterminated quote in DuckDB type: ${text}`);
        }
        if (text[j] === char) {
          if (text[j + 1] === char) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      i = j + 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`Unbalanced parentheses in DuckDB type: ${text}`);
      }
    } else if (depth === 0 && visit(char, i)) {
      return;
    }
    i += 1;
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced parentheses in DuckDB type: ${text}`);
  }
}

/**
 * Splits `text` on commas that are not inside quotes or parentheses.
 */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  walkTopLevel(text, (char, index) => {
    if (char === ',') {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  });
  parts.push(text.slice(start));
  return parts.map((part) => part.trim());
}

function findTopLevel(text: string, predicate: (char: string) => boolean): number {
  let found = -1;
  walkTopLevel(text, (char, index) => {
    if (predicate(char)) {
      found = index;
      return true;
    }
    return false;
  });
  return found;
}

/**
 * Parses one STRUCT entry or UNION member: `name TYPE`, `"quoted name" TYPE`,
 * or (unnamed struct) just `TYPE`.
 */
function parseField(entry: string): DuckDBStructField {
  if (entry.startsWith('"')) {
    let j = 1;
    let name = '';
    for (;;) {
      if (j >= entry.length) {
        throw new Error(`Unterminated field name in DuckDB type: ${entry}`);
      }
      if (entry[j] === '"') {
        if (entry[j + 1] === '"') {
          name += '"';
          j += 2;
          continue;
        }
        break;
      }
      name += entry[j];
      j += 1;
    }
    const rest = entry.slice(j + 1).trim();
    if (!rest) {
      throw new Error(`Missing field type in DuckDB type: ${entry}`);
    }
    return { name, type: parseDuckDBType(rest) };
  }

  const spaceIndex = findTopLevel(entry, (char) => /\s/.test(char));
  if (spaceIndex === -1 || MULTI_WORD_TYPE_RE.test(entry)) {
    return { name: null, type: parseDuckDBType(entry) };
  }
  return {
    name: entry.slice(0, spaceIndex),
    type: parseDuckDBType(entry.slice(spaceIndex + 1)),
  };
}

function parseBaseType(base: string): DuckDBTypeNode {
  const nested = NESTED_TYPE_RE.exec(base);
  if (!nested) {
    if (!base) {
      throw new Error('Empty DuckDB type');
    }
    return { kind: 'scalar', name: base };
  }

  const kind = nested[1].toUpperCase();
  const inner = nested[2];
  // Make sure the parentheses we stripped are one matching pair, so
  // `STRUCT(a INT) , x(1)` style text is rejected instead of misread.
  walkTopLevel(inner, () => {});
  const entries = splitTopLevelCommas(inner);

  if (kind === 'MAP') {
    if (entries.length !== 2) {
      throw new Error(`MAP needs a key and a value type: ${base}`);
    }
    return { kind: 'map', key: parseDuckDBType(entries[0]), value: parseDuckDBType(entries[1]) };
  }

  const fields = entries.map(parseField);
  if (kind === 'UNION') {
    if (fields.some((field) => field.name === null)) {
      throw new Error(`UNION members must be named: ${base}`);
    }
    return { kind: 'union', members: fields };
  }

  const unnamedCount = fields.filter((field) => field.name === null).length;
  if (unnamedCount > 0 && unnamedCount < fields.length) {
    throw new Error(`STRUCT mixes named and unnamed fields: ${base}`);
  }
  return { kind: 'struct', fields };
}

/**
 * Parses a DuckDB type string as printed by `DESCRIBE`, for example
 * `STRUCT("a b" BLOB, x INTEGER[])[3]` or `MAP(VARCHAR, BLOB)`.
 *
 * Throws on text it cannot read; callers that only need a best-effort result
 * should catch and fall back.
 */
export function parseDuckDBType(typeText: string): DuckDBTypeNode {
  const text = typeText.trim();

  // List / array suffixes start at the first top-level `[` and wrap the base
  // type left to right: `INTEGER[3][]` is a LIST of INTEGER[3].
  const bracketIndex = findTopLevel(text, (char) => char === '[');
  const base = bracketIndex === -1 ? text : text.slice(0, bracketIndex).trim();
  const suffix = bracketIndex === -1 ? '' : text.slice(bracketIndex);

  if (suffix && !/^(\[\d*\])+$/.test(suffix)) {
    throw new Error(`Unexpected list or array suffix in DuckDB type: ${typeText}`);
  }

  let node = parseBaseType(base);
  for (const match of suffix.matchAll(/\[(\d*)\]/g)) {
    node =
      match[1] === ''
        ? { kind: 'list', child: node }
        : {
            kind: 'array',
            child: node,
            size: Number(match[1]),
          };
  }
  return node;
}
