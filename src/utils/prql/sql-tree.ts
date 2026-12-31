/**
 * DuckDB 2.0 writes some parts of a query in another way than DuckDB 1.5. This
 * turns the new form into the old one, which everything here reads and which
 * DuckDB 2.0 still accepts.
 *
 * Constants and types also stay as DuckDB wrote them, because only DuckDB can
 * write all of them back. `writeKnownSqlTree` leaves out their old form.
 */

type SqlTreeNode = Record<string, any>;

const TYPE_ALIASES: Record<string, string> = {
  BOOL: 'BOOLEAN',
  LOGICAL: 'BOOLEAN',
  INT: 'INTEGER',
  INT1: 'TINYINT',
  INT2: 'SMALLINT',
  INT4: 'INTEGER',
  INT8: 'BIGINT',
  INT16: 'HUGEINT',
  INT128: 'HUGEINT',
  SHORT: 'SMALLINT',
  SIGNED: 'INTEGER',
  LONG: 'BIGINT',
  FLOAT4: 'FLOAT',
  REAL: 'FLOAT',
  FLOAT8: 'DOUBLE',
  NUMERIC: 'DECIMAL',
  DEC: 'DECIMAL',
  CHAR: 'VARCHAR',
  BPCHAR: 'VARCHAR',
  STRING: 'VARCHAR',
  TEXT: 'VARCHAR',
  NVARCHAR: 'VARCHAR',
  DATETIME: 'TIMESTAMP',
  TIMESTAMPTZ: 'TIMESTAMP WITH TIME ZONE',
};

const MAX_DECIMAL_DIGITS = 38;

/** A constant whose text is not its value, such as `X'61'` for the text `a`. */
const UNKNOWN = 'UNKNOWN';

export const isPlainConstant = ({ value }: SqlTreeNode): boolean => value?.type?.id !== UNKNOWN;

const toValue = (id: string, value: unknown, typeInfo: SqlTreeNode | null = null) => ({
  type: { id, type_info: typeInfo },
  is_null: false,
  value,
});

function readInteger(text: string) {
  const digits = text.replaceAll('_', '');
  const number = BigInt(digits);
  const fits = (bits: number) => BigInt.asIntN(bits, number) === number;
  // eslint-disable-next-line no-nested-ternary
  const id = fits(32) ? 'INTEGER' : fits(64) ? 'BIGINT' : 'HUGEINT';
  return toValue(id, Number.isSafeInteger(Number(digits)) ? Number(digits) : digits);
}

function readDecimal(text: string) {
  const [, sign, whole, fraction = ''] =
    /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text.replaceAll('_', '')) ?? [];
  if (whole === undefined || whole.length + fraction.length > MAX_DECIMAL_DIGITS) {
    return toValue('DOUBLE', Number(text));
  }
  const digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
  const value = `${sign}${digits}`;
  return toValue('DECIMAL', Number.isSafeInteger(Number(value)) ? Number(value) : value, {
    type: 'DECIMAL_TYPE_INFO',
    width: Math.max(digits.length, fraction.length),
    scale: fraction.length,
  });
}

function readLiteral({ kind, text }: { kind: string; text: string }) {
  switch (kind) {
    case 'NULL_LITERAL':
      return { type: { id: 'NULL', type_info: null }, is_null: true };
    case 'BOOLEAN':
      return toValue('BOOLEAN', text === 'true');
    case 'STRING':
      return toValue('VARCHAR', text);
    case 'INTEGER':
      return /^[+-]?\d[\d_]*$/.test(text) ? readInteger(text) : toValue(UNKNOWN, text);
    case 'NUMERIC':
      return readDecimal(text);
    default:
      return toValue(UNKNOWN, text);
  }
}

function readType({ type_name: name, schema, catalog, children }: SqlTreeNode) {
  const upper = String(name).toUpperCase();
  const id = TYPE_ALIASES[upper] ?? upper;
  if (schema || catalog) return { id: 'UNBOUND', type_info: { type: 'UNBOUND_TYPE_INFO', name } };
  if (id === 'DECIMAL') {
    const [width, scale] = (children ?? []).map((child: SqlTreeNode) =>
      Number(child.literal?.text),
    );
    return {
      id,
      type_info: {
        type: 'DECIMAL_TYPE_INFO',
        width: width ?? 18,
        scale: scale ?? (width === undefined ? 3 : 0),
      },
    };
  }
  // DuckDB has always ignored the length of a text.
  const isPlain = id === 'VARCHAR' || !children?.length;
  return { id, type_info: isPlain ? null : { type: 'OTHER_TYPE_INFO', name } };
}

const isObject = (value: unknown): value is SqlTreeNode => !!value && typeof value === 'object';

/** Changes the tree in place, and returns it. */
export function toKnownSqlTree<T>(tree: T): T {
  if (Array.isArray(tree)) {
    tree.forEach(toKnownSqlTree);
  } else if (isObject(tree)) {
    const node = tree as SqlTreeNode;
    if ((node.class === 'FUNCTION' || node.class === 'WINDOW') && Array.isArray(node.arguments)) {
      node.children = node.arguments.map(({ name, expression }: SqlTreeNode) =>
        name && isObject(expression) ? { ...expression, alias: name } : expression,
      );
      delete node.arguments;
    }
    // A common table expression.
    if (isObject(node.query_node) && !node.query) {
      node.query = { node: node.query_node };
      delete node.query_node;
    }
    // Several queries with the same set operation between them.
    if (node.type === 'SET_OPERATION_NODE' && Array.isArray(node.children) && !node.left) {
      const { children, ...rest } = node;
      const nested = children
        .slice(1, -1)
        .reduce(
          (left, right) => ({ ...rest, modifiers: [], cte_map: { map: [] }, left, right }),
          children[0],
        );
      delete node.children;
      Object.assign(node, { left: nested, right: children.at(-1) });
    }
    Object.values(node).forEach(toKnownSqlTree);
    if (node.class === 'CONSTANT' && isObject(node.literal) && !node.value) {
      node.value = readLiteral(node.literal as { kind: string; text: string });
    }
    if (node.class === 'CAST' && isObject(node.type_expr) && !node.cast_type) {
      node.cast_type = readType(node.type_expr);
    }
  }
  return tree;
}

/** The JSON of a tree for DuckDB, without what `toKnownSqlTree` added to it. */
export const writeKnownSqlTree = (tree: unknown): string =>
  JSON.stringify(tree, function leaveOut(this: SqlTreeNode, key, value) {
    const isAdded =
      (key === 'value' && this.class === 'CONSTANT' && this.literal) ||
      (key === 'cast_type' && this.class === 'CAST' && this.type_expr);
    return isAdded ? undefined : value;
  });

/**
 * Whether everything that matters for the safety of a query is where the checks
 * look for it. If a later version of DuckDB moves it, they must not overlook it.
 */
export function isKnownSqlTree(tree: unknown): boolean {
  if (Array.isArray(tree)) return tree.every(isKnownSqlTree);
  if (!isObject(tree)) return true;
  const { class: kind, type } = tree;
  if ((kind === 'FUNCTION' || kind === 'WINDOW') && !isCall(tree)) return false;
  if (kind === 'CONSTANT' && !isObject(tree.value)) return false;
  if (type === 'TABLE_FUNCTION' && !(isObject(tree.function) && isCall(tree.function)))
    return false;
  if (type === 'SET_OPERATION_NODE' && !(isObject(tree.left) && isObject(tree.right))) return false;
  if (type === 'BASE_TABLE' && typeof tree.table_name !== 'string') return false;
  return Object.values(tree).every(isKnownSqlTree);
}

const isCall = ({ function_name: name, children }: SqlTreeNode) =>
  typeof name === 'string' && Array.isArray(children) && children.every(isObject);
