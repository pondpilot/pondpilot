/**
 * Converts SQL to PRQL. The input is not text but what DuckDB's own parser
 * makes of it (`json_serialize_sql`), so there is no second SQL parser that
 * could disagree with it.
 *
 * Everything that PRQL has no words for becomes raw SQL inside of the query.
 * Those parts come back as placeholders, as only DuckDB can write them, see
 * `SqlConversion.rawParts`.
 */
import {
  canWritePrqlName,
  isPrqlLibraryName,
  quotePrqlColumn as quoteColumn,
  quotePrqlName as quoteName,
} from './names';
import { toKnownSqlTree, writeKnownSqlTree } from './sql-tree';
import { toPrqlLiteral } from './steps';

/** A node of the tree. Its fields depend on `class` and `type`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SqlNode = Record<string, any>;

export class UnsupportedSqlError extends Error {
  constructor(feature: string) {
    super(`PRQL has no equivalent for ${feature}`);
    this.name = 'UnsupportedSqlError';
  }
}

const checkName = (name: string): string => {
  if (!canWritePrqlName(name)) throw new UnsupportedSqlError(`the name ${name}`);
  return name;
};
const quotePrqlName = (name: string) => quoteName(checkName(name));
const quotePrqlColumn = (name: string) => quoteColumn(checkName(name));

export type SqlConversionOptions = {
  /** Names of functions that turn many rows into one. */
  aggregates: Set<string>;
  /** Lower case columns by `getTableKey`. Needed to name the table of a column after a join. */
  columnsByTable: Map<string, string[]>;
  /**
   * `sum` in PRQL is 0 without values, but null in SQL. True writes the SQL
   * function, which is always right but not as nice to read.
   */
  isStrict: boolean;
};

export type SqlConversion = {
  prql: string;
  /** Trees that DuckDB has to turn into SQL for the placeholders in the text. */
  rawParts: { placeholder: string; node: SqlNode; references: Map<string, string> }[];
  /** The result has other column names, as these had none in the SQL. */
  hasNewNames: boolean;
};

const COMPARISONS: Record<string, string> = {
  COMPARE_EQUAL: '==',
  COMPARE_NOTEQUAL: '!=',
  COMPARE_LESSTHAN: '<',
  COMPARE_GREATERTHAN: '>',
  COMPARE_LESSTHANOREQUALTO: '<=',
  COMPARE_GREATERTHANOREQUALTO: '>=',
};

/** Functions with one argument that do exactly the same. */
const SAME_FUNCTIONS: Record<string, string> = {
  lower: 'text.lower',
  upper: 'text.upper',
  trim: 'text.trim',
  ltrim: 'text.ltrim',
  rtrim: 'text.rtrim',
  length: 'text.length',
  abs: 'math.abs',
  floor: 'math.floor',
  ceil: 'math.ceil',
  ceiling: 'math.ceil',
  sqrt: 'math.sqrt',
  ln: 'math.ln',
  exp: 'math.exp',
};

const SAME_AGGREGATES: Record<string, string> = {
  avg: 'average',
  mean: 'average',
  min: 'min',
  max: 'max',
};

const LIKE_OPERATORS: Record<string, string> = {
  '~~': 'LIKE',
  '!~~': 'NOT LIKE',
  '~~*': 'ILIKE',
  '!~~*': 'NOT ILIKE',
};

const TYPE_NAMES: Record<string, string> = {
  INTEGER: 'int',
  VARCHAR: 'text',
  DOUBLE: 'float8',
  BOOLEAN: 'bool',
  DATE: 'date',
  TIMESTAMP: 'timestamp',
  BIGINT: 'bigint',
  SMALLINT: 'smallint',
  TINYINT: 'tinyint',
  FLOAT: 'real',
  HUGEINT: 'hugeint',
  TIME: 'time',
};

const NUMBER_TYPES = new Set([
  ...['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT'],
  ...['UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT'],
]);

/** Higher binds stronger. */
const enum Level {
  Or = 1,
  And,
  Compare,
  Add,
  Multiply,
  /** Needs no brackets, not even as an argument. */
  Atom,
}

type Expression = { text: string; level: Level };

type Relation = { alias: string; key: string };

type Output = {
  name: string;
  node: SqlNode;
  /** How later steps call it. */
  reference: string;
};

type Scope = {
  relations: Relation[];
  /** Trees that a column exists for already, by `toKey`. */
  known: Map<string, string>;
};

export const getTableKey = (node: SqlNode): string =>
  [node.catalog_name, node.schema_name, node.table_name]
    .filter(Boolean)
    .map((part: string) => part.toLowerCase())
    .join('\u0000');

/** The same for equal expressions, wherever they are and whatever their name is. */
function toKey(node: unknown): string {
  return JSON.stringify(node, (field, value) =>
    field === 'query_location' || field === 'alias' ? undefined : value,
  );
}

function someNode(node: unknown, test: (node: SqlNode) => boolean): boolean {
  if (Array.isArray(node)) return node.some((item) => someNode(item, test));
  if (!node || typeof node !== 'object') return false;
  return (
    test(node as SqlNode) || Object.values(node as SqlNode).some((value) => someNode(value, test))
  );
}

const isNullConstant = (node: SqlNode) => node.class === 'CONSTANT' && node.value.is_null;

/** All tables that a query names, with the key for `columnsByTable`. */
export function findSqlTables(node: unknown): Map<string, SqlNode> {
  const tables = new Map<string, SqlNode>();
  someNode(node, (candidate) => {
    if (candidate.type === 'BASE_TABLE') tables.set(getTableKey(candidate), candidate);
    return false;
  });
  return tables;
}

class SqlConverter {
  readonly rawParts: SqlConversion['rawParts'] = [];
  readonly declarations: string[] = [];
  hasNewNames = false;
  private readonly commonTables = new Map<string, string[] | null>();
  private hiddenColumns = 0;

  constructor(private readonly options: SqlConversionOptions) {}

  // ---------- Queries ----------

  convertQuery(node: SqlNode): string[] {
    this.convertCommonTables(node);
    if (node.type === 'SELECT_NODE') return this.convertSelect(node);
    if (node.type === 'SET_OPERATION_NODE') return this.convertUnion(node);
    throw new UnsupportedSqlError('this kind of query');
  }

  private convertCommonTables(node: SqlNode): void {
    for (const { key, value } of node.cte_map?.map ?? []) {
      if (value.query.node.type === 'RECURSIVE_CTE_NODE') {
        throw new UnsupportedSqlError('a recursive query');
      }
      if (value.aliases?.length) throw new UnsupportedSqlError('column names of a WITH table');
      // PRQL cannot quote the name of a `let`.
      if (!/^[a-z_][a-z0-9_]*$/i.test(key)) throw new UnsupportedSqlError(`the name ${key}`);
      const steps = this.convertQuery(value.query.node);
      this.commonTables.set(key.toLowerCase(), this.getOutputNames(value.query.node));
      this.declarations.push(`let ${key} = (\n${indent(steps.join('\n'))}\n)`);
    }
  }

  /** The columns of a query, or null if they depend on a table. */
  private getOutputNames(node: SqlNode): string[] | null {
    if (node.type !== 'SELECT_NODE') return node.left ? this.getOutputNames(node.left) : null;
    if (node.select_list.some((item: SqlNode) => item.class === 'STAR')) {
      const { from_table: from } = node;
      const [only] = node.select_list;
      if (
        node.select_list.length !== 1 ||
        hasExclusions(only) ||
        only.relation_name ||
        from.type !== 'BASE_TABLE'
      ) {
        return null;
      }
      return this.getTableColumns(from);
    }
    return this.nameOutputs(node.select_list).map(({ name }) => name.toLowerCase());
  }

  private getTableColumns(table: SqlNode): string[] | null {
    if (!table.schema_name && this.commonTables.has(table.table_name.toLowerCase())) {
      return this.commonTables.get(table.table_name.toLowerCase())!;
    }
    return this.options.columnsByTable.get(getTableKey(table)) ?? null;
  }

  private convertUnion(node: SqlNode): string[] {
    if (node.setop_type !== 'UNION' || node.setop_by_name) {
      throw new UnsupportedSqlError(`${node.setop_type ?? 'this'} between queries`);
    }
    const left = this.convertQuery(node.left);
    const right = this.convertQuery(node.right);
    const steps = [
      ...left,
      right.length === 1 && /^from \S+$/.test(right[0])
        ? right[0].replace(/^from/, 'append')
        : `append (\n${indent(right.join('\n'))}\n)`,
    ];
    if (node.setop_all === false) steps.push('group this (take 1)');

    const names = this.getOutputNames(node.left);
    const outputs = (names ?? []).map((name): Output => ({
      name,
      node: { class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: [name] },
      reference: quotePrqlColumn(name),
    }));
    steps.push(...this.convertModifiers(node, outputs, { relations: [], known: new Map() }));
    return steps;
  }

  private convertSelect(node: SqlNode): string[] {
    if (node.sample) throw new UnsupportedSqlError('a sample');
    if (node.group_sets && node.group_sets.length > 1) {
      throw new UnsupportedSqlError('several groupings at once');
    }

    this.moveJoinConditions(node);
    const scope: Scope = { relations: [], known: new Map() };
    const steps = this.convertFrom(node.from_table, scope, true);
    if (node.where_clause) steps.push(...this.convertFilter(node.where_clause, scope));

    const isGrouped =
      node.group_expressions?.length > 0 ||
      node.aggregate_handling === 'FORCE_AGGREGATES' ||
      this.hasAggregate([node.select_list, node.having]);
    if (isGrouped) return [...steps, ...this.convertGroup(node, scope)];
    if (node.having) throw new UnsupportedSqlError('HAVING without groups');
    return [...steps, ...this.convertProjection(node, scope)];
  }

  /** `FROM a, b WHERE a.id = b.id` is a join with a condition. */
  private moveJoinConditions(node: SqlNode): void {
    const { from_table: join } = node;
    if (join.type !== 'JOIN' || join.ref_type !== 'CROSS' || !node.where_clause) return;
    const parts: SqlNode[] =
      node.where_clause.type === 'CONJUNCTION_AND'
        ? node.where_clause.children
        : [node.where_clause];
    const right = (join.right.alias || join.right.table_name || '').toLowerCase();
    const conditions = parts.filter(
      (part) =>
        part.type === 'COMPARE_EQUAL' &&
        [part.left, part.right].every(
          (side) => side.class === 'COLUMN_REF' && side.column_names.length === 2,
        ) &&
        [part.left, part.right].filter((side) => side.column_names[0].toLowerCase() === right)
          .length === 1,
    );
    if (conditions.length === 0) return;

    const rest = parts.filter((part) => !conditions.includes(part));
    const combine = (list: SqlNode[]) =>
      list.length > 1
        ? { class: 'CONJUNCTION', type: 'CONJUNCTION_AND', alias: '', children: list }
        : (list[0] ?? null);
    node.from_table = { ...join, ref_type: 'REGULAR', condition: combine(conditions) };
    node.where_clause = combine(rest);
  }

  // ---------- Tables ----------

  /** The steps for a table, a join or a subquery at the start of a query. */
  private convertFrom(node: SqlNode, scope: Scope, isFirst: boolean): string[] {
    if (node.sample) throw new UnsupportedSqlError('a sample');
    if (node.type === 'JOIN') return this.convertJoin(node, scope);
    const { text } = this.convertSource(node, scope);
    return [`${isFirst ? 'from' : 'join'} ${text}`];
  }

  private convertSource(node: SqlNode, scope: Scope): { text: string; relation: Relation } {
    if (node.column_name_alias?.length && node.type !== 'TABLE_FUNCTION') {
      throw new UnsupportedSqlError('new names for columns');
    }

    const add = (alias: string, key: string, text: string, isNamed: boolean) => {
      if (
        scope.relations.some((relation) => relation.alias.toLowerCase() === alias.toLowerCase())
      ) {
        throw new UnsupportedSqlError(`two tables with the name ${alias}`);
      }
      const relation = { alias, key };
      scope.relations.push(relation);
      return { text: isNamed ? `${quotePrqlName(alias)}=${text}` : text, relation };
    };

    if (node.type === 'BASE_TABLE') {
      if (node.at_clause) throw new UnsupportedSqlError('an older version of a table');
      // PRQL takes a table `date` for its own word, unless a schema is in front.
      const schema = node.schema_name || (isPrqlLibraryName(node.table_name) ? 'main' : undefined);
      const text = [node.catalog_name, schema, node.table_name]
        .filter(Boolean)
        .map(quotePrqlName)
        .join('.');
      const alias = node.alias || node.table_name;
      return add(alias, getTableKey(node), text, alias !== node.table_name);
    }

    if (node.type === 'SUBQUERY') {
      const alias = node.alias || `query_${scope.relations.length + 1}`;
      const key = `subquery\u0000${this.rawParts.length}\u0000${alias}\u0000${scope.relations.length}`;
      const steps = this.convertQuery(node.subquery.node);
      const names = this.getOutputNames(node.subquery.node);
      if (names) this.options.columnsByTable.set(key, names);
      return add(alias, key, `(\n${indent(steps.join('\n'))}\n)`, true);
    }

    if (node.type === 'TABLE_FUNCTION') {
      const alias = node.alias || node.function?.function_name || 'source';
      const query = {
        ...EMPTY_SELECT,
        select_list: [EMPTY_STAR],
        from_table: { ...node, alias: node.column_name_alias?.length ? alias : '' },
      };
      return add(alias, `function\u0000${alias}`, `s"${this.addRawPart(query, null)}"`, true);
    }

    throw new UnsupportedSqlError('a query without a table');
  }

  private convertJoin(node: SqlNode, scope: Scope): string[] {
    const sides: Record<string, string> = {
      INNER: '',
      LEFT: 'side:left ',
      RIGHT: 'side:right ',
      FULL: 'side:full ',
      OUTER: 'side:full ',
    };
    const side = sides[node.join_type];
    if (side === undefined || !['REGULAR', 'CROSS'].includes(node.ref_type ?? 'REGULAR')) {
      throw new UnsupportedSqlError('this kind of join');
    }
    if (node.right.type === 'JOIN') throw new UnsupportedSqlError('a join inside of a join');

    const steps = this.convertFrom(node.left, scope, true);
    const { text, relation } = this.convertSource(node.right, scope);

    let condition = 'true';
    if (node.using_columns?.length) {
      // SQL merges these columns into one. From the left is the same, unless
      // the left side can be missing.
      if (['RIGHT', 'FULL', 'OUTER'].includes(node.join_type)) {
        throw new UnsupportedSqlError('USING in this kind of join');
      }
      condition = node.using_columns
        .map((column: string) => {
          const left = this.findRelation(column, {
            ...scope,
            relations: scope.relations.filter((other) => other !== relation),
          });
          return left === scope.relations[0] && scope.relations.length === 2
            ? `==${quotePrqlName(column)}`
            : `${left.alias}.${quotePrqlName(column)} == ${relation.alias}.${quotePrqlName(column)}`;
        })
        .join(' && ');
      this.mergedColumns.push(
        ...node.using_columns.map((column: string) => ({ relation, column: column.toLowerCase() })),
      );
    } else if (node.condition) {
      condition = this.convertJoinCondition(node.condition, scope, relation);
    }
    steps.push(`join ${side}${text} (${condition})`);
    return steps;
  }

  /** Columns that USING removes from the right table. */
  private readonly mergedColumns: { relation: Relation; column: string }[] = [];

  /** `a.id = b.id` is `==id`, which PRQL has for the first join only. */
  private convertJoinCondition(node: SqlNode, scope: Scope, right: Relation): string {
    const isShort =
      node.type === 'COMPARE_EQUAL' &&
      scope.relations.length === 2 &&
      [node.left, node.right].every(
        (part: SqlNode) => part.class === 'COLUMN_REF' && part.column_names.length === 2,
      );
    if (isShort) {
      const [a, b] = [node.left, node.right].map((part: SqlNode) => part.column_names as string[]);
      const aliases = [a[0].toLowerCase(), b[0].toLowerCase()].sort();
      const expected = [scope.relations[0].alias, right.alias]
        .map((name) => name.toLowerCase())
        .sort();
      if (a[1] === b[1] && aliases.join() === expected.join()) return `==${quotePrqlName(a[1])}`;
    }
    return this.convert(node, scope).text;
  }

  // ---------- Steps ----------

  private convertFilter(node: SqlNode, scope: Scope): string[] {
    const parts = node.type === 'CONJUNCTION_AND' ? node.children : [node];
    return parts.map((part: SqlNode) => `filter ${standAlone(this.convert(part, scope))}`);
  }

  private hasAggregate(node: unknown): boolean {
    // An aggregate in a subquery or a window belongs to that.
    const search = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(search);
      if (!value || typeof value !== 'object') return false;
      const item = value as SqlNode;
      if (item.class === 'SUBQUERY') return false;
      if (item.class === 'FUNCTION' && this.isAggregate(item)) return true;
      return Object.values(item).some(search);
    };
    return search(node);
  }

  private readonly isAggregate = (node: SqlNode) =>
    node.class === 'FUNCTION' && this.options.aggregates.has(node.function_name);

  /** Names for the columns of a query, also for those that SQL names by their text. */
  private nameOutputs(list: SqlNode[]): Output[] {
    const taken = new Set<string>();
    return list.map((node) => {
      let wanted: string = node.alias ?? '';
      if (!wanted && node.class === 'COLUMN_REF') wanted = node.column_names.at(-1);
      if (!wanted) {
        this.hasNewNames = true;
        wanted = describeNode(node);
      }
      let name = wanted;
      for (let index = 2; taken.has(name.toLowerCase()); index += 1) name = `${wanted}_${index}`;
      if (name !== wanted) this.hasNewNames = true;
      taken.add(name.toLowerCase());
      return { name, node, reference: quotePrqlColumn(name) };
    });
  }

  private writeOutput({ name, node }: Output, scope: Scope): string {
    const expression = stripBrackets(this.convert(node, scope));
    const isSameName =
      node.class === 'COLUMN_REF' &&
      !expression.startsWith('s"') &&
      !scope.known.has(toKey(node)) &&
      node.column_names.at(-1) === name;
    return isSameName || expression === quotePrqlName(name)
      ? expression
      : `${quotePrqlName(name)} = ${wrapPipeline(expression)}`;
  }

  private convertGroup(node: SqlNode, scope: Scope): string[] {
    if (node.select_list.some((item: SqlNode) => item.class === 'STAR')) {
      throw new UnsupportedSqlError('* together with groups');
    }
    const outputs = this.nameOutputs(node.select_list);
    const isAll = node.aggregate_handling === 'FORCE_AGGREGATES';

    const keyNodes: SqlNode[] = isAll
      ? outputs.filter(({ node: item }) => !this.hasAggregate(item)).map(({ node: item }) => item)
      : (node.group_expressions ?? []).map((item: SqlNode) => {
          if (item.class === 'CONSTANT' && NUMBER_TYPES.has(item.value.type.id)) {
            const output = outputs[Number(item.value.value) - 1];
            if (!output) throw new UnsupportedSqlError('this position in GROUP BY');
            return output.node;
          }
          // `GROUP BY month` can mean the alias, unless a table has that column.
          if (item.class === 'COLUMN_REF' && item.column_names.length === 1) {
            const name = item.column_names[0].toLowerCase();
            const alias = outputs.find(
              ({ node: other }) => other.alias?.toLowerCase() === name && !this.hasAggregate(other),
            );
            if (alias && !this.isTableColumn(name, scope)) return alias.node;
          }
          return item;
        });

    const inner: Scope = { relations: [], known: new Map() };
    const keys: string[] = [];
    const order: string[] = [];
    for (const key of keyNodes) {
      const identity = toKey(key);
      if (!inner.known.has(identity)) {
        const output =
          outputs.find((candidate) => toKey(candidate.node) === identity) ?? this.nameHidden(key);
        keys.push(this.writeOutput(output, scope));
        order.push(output.name);
        this.rememberOutput(inner, output, scope);
      }
    }

    // Each aggregate becomes a column. Calculations with them follow in the
    // same place, as PRQL allows that.
    const aggregates: string[] = [];
    const late: Output[] = [];
    for (const output of outputs) {
      if (!inner.known.has(toKey(output.node)) && !this.hasAggregate(output.node)) {
        // `lower(region) || '!'` of a key `lower(region)`, or a constant.
        if (!this.isKnownIn(output.node, inner, outputs)) {
          throw new UnsupportedSqlError(`${output.name}, which is neither grouped nor aggregated,`);
        }
        late.push(output);
      } else if (!inner.known.has(toKey(output.node))) {
        aggregates.push(
          this.writeOutput(output, { ...scope, known: this.getKeyTexts(keyNodes, scope) }),
        );
        order.push(output.name);
        this.rememberOutput(inner, output, scope);
      }
    }

    const filters: SqlNode[] = [];
    if (node.having) {
      filters.push(
        ...(node.having.type === 'CONJUNCTION_AND' ? node.having.children : [node.having]),
      );
    }
    const orders = this.getOrders(node);
    const addHidden = (tree: unknown) =>
      someNode(tree, (item) => {
        if (this.isAggregate(item) && !inner.known.has(toKey(item))) {
          const output = this.nameHidden(item);
          aggregates.push(this.writeOutput(output, scope));
          order.push(output.name);
          this.rememberOutput(inner, output, scope);
        }
        return false;
      });
    addHidden(filters);
    addHidden(orders.map(({ expression }) => expression));

    // `HAVING total > 5` with the alias of an aggregate.
    for (const { name, node: item } of outputs) {
      if (item.alias) {
        const reference = { class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: [name] };
        if (!inner.known.has(toKey(reference)))
          inner.known.set(toKey(reference), quotePrqlColumn(name));
      }
    }

    const aggregate = writeBlock('aggregate', aggregates);
    const steps: string[] = [];
    if (keys.length > 0) {
      steps.push(
        aggregates.length > 0
          ? `group {${keys.join(', ')}} (\n${indent(aggregate)}\n)`
          : `group {${keys.join(', ')}} (take 1)`,
      );
      // `take 1` keeps all columns of the first row.
      if (aggregates.length === 0) {
        steps.pop();
        steps.push(
          `select {${keys.join(', ')}}`,
          `group {${order.map(quotePrqlColumn).join(', ')}} (take 1)`,
        );
      }
    } else {
      steps.push(aggregate);
    }
    steps.push(...filters.map((item) => `filter ${standAlone(this.convert(item, inner))}`));

    if (late.length > 0) {
      steps.push(
        writeBlock(
          'derive',
          late.map((output) => this.writeOutput(output, inner)),
        ),
      );
      for (const output of late) {
        order.push(output.name);
        inner.known.set(toKey(output.node), output.reference);
      }
    }

    const wanted = outputs.map(({ name }) => name);
    const isInOrder = wanted.join('\u0000') === order.join('\u0000');
    const projection = isInOrder ? [] : [`select {${wanted.map(quotePrqlColumn).join(', ')}}`];

    // Hidden columns can be needed for the order, so they go last.
    const isOrderVisible = !orders.some(({ expression }) =>
      someNode(expression, (item) => /^_/.test(inner.known.get(toKey(item)) ?? '')),
    );
    const modifiers = this.convertModifiers(node, outputs, inner);
    return isOrderVisible
      ? [...steps, ...projection, ...modifiers]
      : [...steps, ...modifiers, ...projection];
  }

  /** `GROUP BY lower(x)` also has to match `lower(x) || '!'` in the result. */
  private getKeyTexts(keyNodes: SqlNode[], scope: Scope): Map<string, string> {
    return new Map([
      ...scope.known,
      ...keyNodes
        .filter((key) => key.class !== 'COLUMN_REF')
        .map((key): [string, string] => [toKey(key), this.convert(key, scope).text]),
    ]);
  }

  private nameHidden(node: SqlNode): Output {
    if (node.class === 'COLUMN_REF') {
      const name = node.column_names.at(-1);
      return { name, node, reference: quotePrqlColumn(name) };
    }
    this.hiddenColumns += 1;
    const name = `_${this.hiddenColumns}`;
    return { name, node, reference: name };
  }

  private rememberOutput(inner: Scope, { name, node }: Output, scope: Scope): void {
    const text = quotePrqlColumn(name);
    inner.known.set(toKey(node), text);
    // The same column with and without its table.
    if (node.class === 'COLUMN_REF') {
      const column = node.column_names.at(-1);
      const names = [[column], ...scope.relations.map(({ alias }) => [alias, column])];
      const relation = this.findRelationOf(node.column_names, scope);
      for (const column_names of names) {
        const isSame =
          column_names.length === 1 ||
          relation?.alias.toLowerCase() === column_names[0].toLowerCase();
        const key = toKey({ class: 'COLUMN_REF', type: 'COLUMN_REF', column_names });
        if (isSame && !inner.known.has(key)) inner.known.set(key, text);
      }
    }
  }

  private convertProjection(query: SqlNode, scope: Scope): string[] {
    let node = query;
    const list: SqlNode[] = node.select_list;
    const steps: string[] = [];

    if (node.qualify) {
      steps.push(
        `derive {_qualify = ${wrapPipeline(stripBrackets(this.convert(node.qualify, scope)))}}`,
      );
      steps.push('filter _qualify');
      if (list.some((item) => item.class === 'STAR')) {
        if (list.length > 1 || hasExclusions(list[0]) || list[0].relation_name) {
          throw new UnsupportedSqlError('* together with QUALIFY');
        }
        steps.push('select !{_qualify}', ...this.convertModifiers(node, [], scope));
        return steps;
      }
    }

    const stars = list.filter((item) => item.class === 'STAR');
    if (stars.length > 0) return [...steps, ...this.convertStar(node, scope)];

    const outputs = this.nameOutputs(list);
    const orders = this.getOrders(node);

    const distinct = (node.modifiers ?? []).find(
      (modifier: SqlNode) => modifier.distinct_on_targets?.length > 0,
    );
    if (distinct) {
      const keys = distinct.distinct_on_targets.map((target: SqlNode) =>
        this.argument(target, scope),
      );
      const order = orders.flatMap((item) => this.convertOrder(item, outputs, scope));
      const sort = order.length > 0 ? `  sort {${order.join(', ')}}\n` : '';
      steps.push(`group {${keys.join(', ')}} (\n${sort}  take 1\n)`);
      node = {
        ...node,
        modifiers: node.modifiers.filter((modifier: SqlNode) => modifier !== distinct),
      };
    }
    const select = `select {${outputs.map((output) => this.writeOutput(output, scope)).join(', ')}}`;
    const written =
      select.length > 90
        ? writeBlock(
            'select',
            outputs.map((output) => this.writeOutput(output, scope)),
          )
        : select;

    const after: Scope = { relations: [], known: new Map() };
    for (const output of outputs) this.rememberOutput(after, output, scope);
    for (const { name } of outputs) {
      const reference = { class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: [name] };
      after.known.set(toKey(reference), quotePrqlColumn(name));
    }

    // SQL can order by something that is not in the result.
    const isVisible = orders.every(({ expression }) => this.isKnownIn(expression, after, outputs));
    if (isVisible) {
      return [...steps, written, ...this.convertModifiers(node, outputs, after)];
    }
    // `ORDER BY day, id` with an alias `day` and a column that is not selected.
    const withoutAliases = {
      ...node,
      modifiers: node.modifiers.map((modifier: SqlNode) =>
        modifier.type === 'ORDER_MODIFIER'
          ? {
              ...modifier,
              orders: modifier.orders.map((order: SqlNode) => ({
                ...order,
                expression: replaceAliases(order.expression, outputs),
              })),
            }
          : modifier,
      ),
    };
    const isDistinct = (node.modifiers ?? []).some(
      ({ type }: SqlNode) => type === 'DISTINCT_MODIFIER',
    );
    if (isDistinct) throw new UnsupportedSqlError('this order');
    return [...steps, ...this.convertModifiers(withoutAliases, outputs, scope), written];
  }

  /** Whether an expression only needs columns that the scope has. */
  private isKnownIn(node: SqlNode, scope: Scope, outputs: Output[]): boolean {
    if (scope.known.has(toKey(node))) return true;
    if (node.class === 'CONSTANT') {
      return !NUMBER_TYPES.has(node.value.type.id) || Number(node.value.value) <= outputs.length;
    }
    if (node.class === 'STAR') return true;
    const isKnown = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.every(isKnown);
      if (!value || typeof value !== 'object') return true;
      const item = value as SqlNode;
      if (item.class && scope.known.has(toKey(item))) return true;
      if (item.class === 'COLUMN_REF' || item.class === 'SUBQUERY') return false;
      return Object.values(item).every(isKnown);
    };
    return isKnown(node);
  }

  private convertStar(node: SqlNode, scope: Scope): string[] {
    const list: SqlNode[] = node.select_list;
    if (
      list.some(
        (item) =>
          item.class === 'STAR' &&
          (item.replace_list?.length || item.rename_list?.length || item.expr || item.columns),
      )
    ) {
      throw new UnsupportedSqlError('a * with changes');
    }
    const modifiers = this.convertModifiers(node, [], scope);
    const [first] = list;

    if (list.length === 1 && (!first.relation_name || scope.relations.length === 1)) {
      const excluded: string[] = [
        ...(first.exclude_list ?? []).map((name: string) => this.convertColumn([name], scope)),
        ...(first.qualified_exclude_list ?? []).map(({ table, column }: SqlNode) =>
          this.convertColumn([table, column], scope),
        ),
      ];
      excluded.push(
        ...this.mergedColumns
          .filter(({ relation }) => scope.relations.includes(relation))
          .map(({ relation, column }) => `${relation.alias}.${quotePrqlName(column)}`),
      );
      // The order may need an excluded column.
      return excluded.length > 0
        ? [...modifiers, `select !{${[...new Set(excluded)].join(', ')}}`]
        : modifiers;
    }

    const isPlainFirst = first.class === 'STAR' && !first.relation_name && !hasExclusions(first);
    if (
      isPlainFirst &&
      !list.slice(1).some((item) => item.class === 'STAR') &&
      this.mergedColumns.length === 0
    ) {
      const outputs = this.nameOutputs(list.slice(1));
      const known: Scope = { ...scope, known: new Map(scope.known) };
      for (const { name, node: item } of outputs) {
        known.known.set(toKey(item), quotePrqlColumn(name));
        if (item.alias) {
          known.known.set(
            toKey({ class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: [name] }),
            quotePrqlName(name),
          );
        }
      }
      if (
        outputs.some(
          ({ node: item, name }) =>
            item.class === 'COLUMN_REF' && item.column_names.at(-1) === name,
        )
      ) {
        throw new UnsupportedSqlError('* together with one of its columns');
      }
      return [
        writeBlock(
          'derive',
          outputs.map((output) => this.writeOutput(output, scope)),
        ),
        ...this.convertModifiers(node, [], known),
      ];
    }

    if (
      list.every((item) => item.class !== 'STAR' || (item.relation_name && !hasExclusions(item)))
    ) {
      if (modifiers.some((step) => step.startsWith('group')))
        throw new UnsupportedSqlError('DISTINCT with *');
      const outputs = this.nameOutputs(list.filter((item) => item.class !== 'STAR'));
      const items = list.map((item) => {
        if (item.class !== 'STAR')
          return this.writeOutput(
            outputs.find((output) => output.node === item)!,
            scope,
          );
        const relation = scope.relations.find(
          ({ alias }) => alias.toLowerCase() === item.relation_name.toLowerCase(),
        );
        if (!relation) throw new UnsupportedSqlError(`${item.relation_name}.*`);
        return `${quotePrqlName(relation.alias)}.*`;
      });
      return [...modifiers, `select {${items.join(', ')}}`];
    }
    throw new UnsupportedSqlError('* in this place');
  }

  private getOrders(node: SqlNode): { type: string; null_order: string; expression: SqlNode }[] {
    return (node.modifiers ?? [])
      .filter(({ type }: SqlNode) => type === 'ORDER_MODIFIER')
      .flatMap(({ orders }: SqlNode) => orders);
  }

  private convertModifiers(node: SqlNode, outputs: Output[], scope: Scope): string[] {
    const steps: string[] = [];
    for (const modifier of node.modifiers ?? []) {
      if (modifier.type === 'DISTINCT_MODIFIER') {
        if (modifier.distinct_on_targets?.length) throw new UnsupportedSqlError('DISTINCT ON');
        steps.push('group this (take 1)');
      } else if (modifier.type === 'ORDER_MODIFIER') {
        const keys = modifier.orders.flatMap((order: SqlNode) =>
          this.convertOrder(order, outputs, scope),
        );
        steps.push(`sort {${keys.join(', ')}}`);
      } else if (modifier.type === 'LIMIT_MODIFIER') {
        const limit = toCount(modifier.limit);
        const offset = toCount(modifier.offset) ?? 0;
        if (limit === 0) throw new UnsupportedSqlError('LIMIT 0');
        if (limit === null) steps.push(`take ${offset + 1}..`);
        else steps.push(offset > 0 ? `take ${offset + 1}..${offset + limit}` : `take ${limit}`);
      } else {
        throw new UnsupportedSqlError('this limit');
      }
    }
    return steps;
  }

  private convertOrder(order: SqlNode, outputs: Output[], scope: Scope): string[] {
    const isDescending = order.type === 'DESCENDING';
    const write = (text: string) => {
      const key = isDescending ? `-${text}` : text;
      return /NULLS.FIRST/.test(order.null_order) ? [`(${text} != null)`, key] : [key];
    };
    const { expression } = order;

    if (expression.class === 'STAR') {
      if (outputs.length === 0) throw new UnsupportedSqlError('ORDER BY ALL with *');
      return outputs.flatMap(({ reference }) => write(reference));
    }
    if (expression.class === 'CONSTANT' && NUMBER_TYPES.has(expression.value.type.id)) {
      const output = outputs[Number(expression.value.value) - 1];
      if (!output) throw new UnsupportedSqlError('this position in ORDER BY');
      return write(output.reference);
    }
    const { text, level } = this.convert(expression, scope);
    return write(
      level === Level.Atom && !/^-/.test(text) ? text : `(${stripBrackets({ text, level })})`,
    );
  }

  // ---------- Expressions ----------

  private convert(node: SqlNode, scope: Scope): Expression {
    const known = scope.known.get(toKey(node));
    if (known) return { text: known, level: Level.Atom };

    switch (node.class) {
      case 'COLUMN_REF':
        return atom(this.convertColumn(node.column_names, scope, node));
      case 'CONSTANT':
        return this.convertConstant(node, scope);
      case 'COMPARISON': {
        const operator = COMPARISONS[node.type];
        // `x = NULL` is never true, but `x == null` is.
        if (!operator || isNullConstant(node.left) || isNullConstant(node.right))
          return this.raw(node, scope);
        return this.binary(node.left, operator, node.right, Level.Compare, scope);
      }
      case 'CONJUNCTION': {
        const isAnd = node.type === 'CONJUNCTION_AND';
        const level = isAnd ? Level.And : Level.Or;
        return {
          text: node.children
            .map((child: SqlNode) => this.withLevel(child, level, scope))
            .join(isAnd ? ' && ' : ' || '),
          level,
        };
      }
      case 'BETWEEN': {
        const bounds = [node.lower, node.upper].map((item) => this.convert(item, scope).text);
        if (bounds.every((text) => /^(?:\d+(?:\.\d+)?|@[\d-]+)$/.test(text))) {
          return atom(
            `(${stripBrackets(this.convert(node.input, scope))} | in ${bounds.join('..')})`,
          );
        }
        return {
          text: `${this.withLevel(node.input, Level.Add, scope)} >= ${this.withLevel(node.lower, Level.Add, scope)} && ${this.withLevel(node.input, Level.Add, scope)} <= ${this.withLevel(node.upper, Level.Add, scope)}`,
          level: Level.And,
        };
      }
      case 'OPERATOR':
        return this.convertOperator(node, scope);
      case 'CASE': {
        const checks = node.case_checks.map(
          ({ when_expr: when, then_expr: then }: SqlNode) =>
            `${stripBrackets(this.convert(when, scope))} => ${this.argument(then, scope)}`,
        );
        if (node.else_expr && !isNullConstant(node.else_expr)) {
          checks.push(`true => ${this.argument(node.else_expr, scope)}`);
        }
        return atom(`(case [${checks.join(', ')}])`);
      }
      case 'CAST':
        return this.convertCast(node, scope);
      case 'FUNCTION':
        return this.convertFunction(node, scope);
      default:
        return this.raw(node, scope);
    }
  }

  private binary(
    left: SqlNode,
    operator: string,
    right: SqlNode,
    level: Level,
    scope: Scope,
  ): Expression {
    // The right side gets brackets for the same level too: `a - (b - c)`.
    return {
      text: `${this.withLevel(left, level, scope)} ${operator} ${this.withLevel(right, level + 1, scope)}`,
      level,
    };
  }

  private withLevel(node: SqlNode, level: Level, scope: Scope): string {
    const expression = this.convert(node, scope);
    return expression.level >= level ? expression.text : `(${expression.text})`;
  }

  /** An argument of a function, which spaces separate from the next one. */
  private argument(node: SqlNode, scope: Scope): string {
    const { text, level } = this.convert(node, scope);
    return level === Level.Atom && !text.startsWith('-')
      ? text
      : `(${stripBrackets({ text, level })})`;
  }

  private convertOperator(node: SqlNode, scope: Scope): Expression {
    const [first, ...rest]: SqlNode[] = node.children;
    switch (node.type) {
      case 'OPERATOR_IS_NULL':
      case 'OPERATOR_IS_NOT_NULL':
        return {
          text: `${this.withLevel(first, Level.Add, scope)} ${node.type === 'OPERATOR_IS_NULL' ? '==' : '!='} null`,
          level: Level.Compare,
        };
      case 'OPERATOR_NOT': {
        const text = standAlone(this.convert(first, scope));
        return atom(/^[\w.`]+$/.test(text) || text.startsWith('(') ? `!${text}` : `!(${text})`);
      }
      case 'OPERATOR_COALESCE':
        return atom(
          `(${node.children.map((child: SqlNode) => this.argument(child, scope)).join(' ?? ')})`,
        );
      case 'COMPARE_IN':
      case 'COMPARE_NOT_IN': {
        if (!rest.every((item) => item.class === 'CONSTANT' && !item.value.is_null))
          return this.raw(node, scope);
        const list = rest.map((item) => this.convert(item, scope).text).join(', ');
        const text = `(${stripBrackets(this.convert(first, scope))} | in [${list}])`;
        return atom(node.type === 'COMPARE_IN' ? text : `!${text}`);
      }
      default:
        return this.raw(node, scope);
    }
  }

  private convertCast(node: SqlNode, scope: Scope): Expression {
    const { id, type_info: info } = node.cast_type;
    if (node.try_cast) return this.raw(node, scope);
    const { child } = node;
    if (child.class === 'CONSTANT' && !child.value.is_null && child.value.type.id === 'VARCHAR') {
      const text = String(child.value.value);
      if (id === 'BOOLEAN' && /^[tf]$/.test(text)) return atom(text === 't' ? 'true' : 'false');
      if (id === 'DATE' && /^\d{4}-\d{2}-\d{2}$/.test(text)) return atom(`@${text}`);
      if (id === 'TIMESTAMP' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text)) {
        return atom(`@${text.replace(' ', 'T')}`);
      }
      return this.raw(node, scope);
    }
    const type =
      id === 'DECIMAL' && info?.width
        ? `\`DECIMAL(${info.width},${info.scale ?? 0})\``
        : info
          ? undefined
          : TYPE_NAMES[id];
    if (!type) return this.raw(node, scope);
    return atom(`(${stripBrackets(this.convert(child, scope))} | as ${type})`);
  }

  private convertConstant(node: SqlNode, scope: Scope): Expression {
    const { type, is_null: isNull, value } = node.value;
    if (isNull) return atom('null');
    if (
      NUMBER_TYPES.has(type.id) &&
      /^\d+$/.test(String(value)) &&
      Number.isSafeInteger(Number(value))
    ) {
      return atom(String(value));
    }
    if (type.id === 'BOOLEAN') return atom(String(value));
    if (type.id === 'VARCHAR') {
      const literal = toPrqlLiteral('string', value);
      return literal ? atom(literal) : this.raw(node, scope);
    }
    if (type.id === 'DECIMAL' && Number.isSafeInteger(value) && value >= 0) {
      const scale = type.type_info?.scale ?? 0;
      const digits = String(value).padStart(scale + 1, '0');
      return atom(scale > 0 ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits);
    }
    return this.raw(node, scope);
  }

  private convertFunction(node: SqlNode, scope: Scope): Expression {
    const { function_name: name, children: args = [] } = node as {
      function_name: string;
      children: SqlNode[];
    };
    const isPlain =
      !node.filter &&
      !node.distinct &&
      !node.order_bys?.orders?.length &&
      !node.schema &&
      !node.export_state;

    if (node.is_operator && isPlain && args.length === 2) {
      if (['+', '-'].includes(name)) return this.binary(args[0], name, args[1], Level.Add, scope);
      if (['*', '/', '%'].includes(name))
        return this.binary(args[0], name, args[1], Level.Multiply, scope);
      return this.convertLike(name, args, scope) ?? this.raw(node, scope);
    }
    if (node.is_operator && isPlain && args.length === 1 && name === '-') {
      return { text: `-${this.argument(args[0], scope)}`, level: Level.Multiply };
    }

    if (this.isAggregate(node)) {
      if (name === 'count_star' && isPlain) return atom('(count this)');
      const isCountDistinct =
        name === 'count' &&
        node.distinct &&
        args.length === 1 &&
        !node.filter &&
        !node.order_bys?.orders?.length;
      if (isCountDistinct) return atom(`(count_distinct ${this.argument(args[0], scope)})`);
      if (isPlain && args.length === 1) {
        const same = name === 'sum' && !this.options.isStrict ? 'sum' : SAME_AGGREGATES[name];
        if (same) return atom(`(${same} ${this.argument(args[0], scope)})`);
      }
      return this.raw(node, scope);
    }

    if (isPlain && args.length === 1 && SAME_FUNCTIONS[name]) {
      return atom(`(${SAME_FUNCTIONS[name]} ${this.argument(args[0], scope)})`);
    }
    if (isPlain && args.length === 2) {
      const [first, second] = args;
      if (name === 'round')
        return atom(`(math.round ${this.argument(second, scope)} ${this.argument(first, scope)})`);
      if (name === 'strftime' && second.class === 'CONSTANT') {
        return atom(
          `(${stripBrackets(this.convert(first, scope))} | date.to_text ${this.argument(second, scope)})`,
        );
      }
      if (name === 'date_trunc' && first.class === 'CONSTANT') {
        return atom(`(date.trunc ${this.argument(first, scope)} ${this.argument(second, scope)})`);
      }
    }
    if (isPlain && name === 'date_diff' && args.length === 3 && args[0].class === 'CONSTANT') {
      const unit = String(args[0].value.value).toLowerCase();
      if (/^(?:day|week|month|quarter|year|hour|minute|second)$/.test(unit)) {
        return atom(
          `(date.diff ${unit} ${this.argument(args[1], scope)} ${this.argument(args[2], scope)})`,
        );
      }
    }
    if (isPlain && name === 'replace' && args.length === 3) {
      return atom(
        `(text.replace ${this.argument(args[1], scope)} ${this.argument(args[2], scope)} ${this.argument(args[0], scope)})`,
      );
    }
    return this.raw(node, scope);
  }

  /** DuckDB would write `(region ~~ 'n%')`. */
  private convertLike(name: string, [input, pattern]: SqlNode[], scope: Scope): Expression | null {
    const words = LIKE_OPERATORS[name];
    if (!words || input.class !== 'COLUMN_REF' || pattern.class !== 'CONSTANT') return null;
    const text = String(pattern.value.value);
    if (pattern.value.is_null || !/^[^\\"{}\n]*$/.test(text)) return null;
    const column = this.convert(input, scope).text;
    if (column.startsWith('s"')) return null;
    return atom(`s"{${column}} ${words} '${text.replaceAll("'", "''")}'"`);
  }

  // ---------- Columns ----------

  private isTableColumn(name: string, { relations }: Scope): boolean {
    return relations.some(({ key }) => this.options.columnsByTable.get(key)?.includes(name));
  }

  private getRelationColumns({ key, alias }: Relation): string[] | null {
    return (
      this.options.columnsByTable.get(key) ??
      this.commonTables.get(key) ??
      this.commonTables.get(alias.toLowerCase()) ??
      null
    );
  }

  private findRelation(column: string, { relations }: Scope): Relation {
    if (relations.length === 1) return relations[0];
    const owners = relations.filter((relation) =>
      this.getRelationColumns(relation)?.includes(column.toLowerCase()),
    );
    const [owner] = owners;
    if (!owner) throw new UnsupportedSqlError(`the column ${column}, whose table is unknown,`);
    return owner;
  }

  private findRelationOf(names: string[], scope: Scope): Relation | null {
    if (names.length === 1) {
      if (scope.relations.length === 0) return null;
      return this.findRelation(names[0], scope);
    }
    if (names.length > 2) return null;
    const table = names[0].toLowerCase();
    return scope.relations.find(({ alias }) => alias.toLowerCase() === table) ?? null;
  }

  private convertColumn(names: string[], scope: Scope, node?: SqlNode): string {
    const name = names.at(-1)!;
    if (names.length === 1) {
      if (scope.relations.length < 2) return quotePrqlColumn(name);
      return `${quotePrqlName(this.findRelation(name, scope).alias)}.${quotePrqlName(name)}`;
    }
    const relation = this.findRelationOf(names, scope);
    // `address.city` can also be a field of a column.
    if (!relation) {
      if (node) return this.raw(node, scope).text;
      throw new UnsupportedSqlError(names.join('.'));
    }
    return scope.relations.length > 1
      ? `${quotePrqlName(relation.alias)}.${quotePrqlName(name)}`
      : quotePrqlColumn(name);
  }

  // ---------- Raw SQL ----------

  private raw(node: SqlNode, scope: Scope): Expression {
    return atom(`s"${this.addRawPart(node, scope)}"`);
  }

  /**
   * Leaves a placeholder for SQL that DuckDB has to write. Columns in it become
   * references that PRQL follows, as it may move the step into a subquery.
   */
  private addRawPart(node: SqlNode, scope: Scope | null): string {
    const references = new Map<string, string>();
    // Names in a subquery or a lambda can mean something else.
    const hasOwnNames = someNode(
      node,
      (item) => item.class === 'SUBQUERY' || item.class === 'LAMBDA' || item.type === 'SELECT_NODE',
    );
    const replace = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(replace);
      if (!value || typeof value !== 'object') return value;
      const item = value as SqlNode;
      const isColumn = item.class === 'COLUMN_REF';
      // Not the node itself, which would then refer to itself.
      const isKnown = item !== node && !!item.class && !!scope?.known.has(toKey(item));
      if ((isColumn || isKnown) && scope && !hasOwnNames) {
        const known = scope.known.get(toKey(item));
        let text = known;
        if (!text) {
          const relation = this.findRelationOf(item.column_names, scope);
          if (!relation || item.column_names.length > 2) return item;
          text = this.convertColumn(item.column_names, scope);
        }
        const name = `pp_ref_${this.rawParts.length}_${references.size}`;
        references.set(name, text);
        return isColumn
          ? { ...item, column_names: [name] }
          : { ...EMPTY_COLUMN, alias: item.alias ?? '', column_names: [name] };
      }
      return Object.fromEntries(
        Object.entries(item).map(([field, part]) => [field, replace(part)]),
      );
    };
    const copy = { ...(replace(node) as SqlNode) };
    if ('alias' in copy) copy.alias = '';
    const placeholder = `\u0001${this.rawParts.length}\u0001`;
    this.rawParts.push({ placeholder, node: copy, references });
    return placeholder;
  }
}

function replaceAliases(tree: unknown, outputs: Output[]): unknown {
  if (Array.isArray(tree)) return tree.map((item) => replaceAliases(item, outputs));
  if (!tree || typeof tree !== 'object') return tree;
  const node = tree as SqlNode;
  if (node.class === 'COLUMN_REF' && node.column_names.length === 1) {
    const name = node.column_names[0].toLowerCase();
    const output = outputs.find(({ node: item }) => item.alias?.toLowerCase() === name);
    return output ? { ...output.node, alias: '' } : node;
  }
  return Object.fromEntries(
    Object.entries(node).map(([field, value]) => [field, replaceAliases(value, outputs)]),
  );
}

const hasExclusions = (star: SqlNode): boolean =>
  star.exclude_list?.length > 0 || star.qualified_exclude_list?.length > 0;

const atom = (text: string): Expression => ({ text, level: Level.Atom });

const indent = (text: string) => text.replace(/^(?=.)/gm, '  ');

/** One line if it is short, otherwise one line for each item. */
function writeBlock(step: string, items: string[]): string {
  const line = `${step} {${items.join(', ')}}`;
  return line.length <= 80 && !line.includes('\n')
    ? line
    : `${step} {\n${items.map((item) => `  ${item},`).join('\n')}\n}`;
}

/** `(sum x)` needs its brackets inside of a calculation, but not alone. */
function stripBrackets({ text }: Expression): string {
  if (!text.startsWith('(') || !text.endsWith(')')) return text;
  let depth = 0;
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = '';
    } else if (character === '"' || character === '`') quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0 && index < text.length - 1) return text;
    }
  }
  const inner = text.slice(1, -1);
  // A pipeline needs its own brackets next to other columns.
  return inner;
}

/** Without brackets, unless it is a pipeline. */
const standAlone = (expression: Expression) => wrapPipeline(stripBrackets(expression));

/** `name = x | as int` would end at the pipe. */
function wrapPipeline(text: string): string {
  const masked = text.replace(/"(?:\\.|[^"\\])*"|`[^`]*`|\([^()]*\)|\|\|/g, '');
  return masked.includes('|') ? `(${text})` : text;
}

function toCount(node: SqlNode | undefined): number | null {
  if (!node) return null;
  if (node.class !== 'CONSTANT' || node.value.is_null) throw new UnsupportedSqlError('this limit');
  const count = Number(node.value.value);
  if (!Number.isSafeInteger(count) || count < 0) throw new UnsupportedSqlError('this limit');
  return count;
}

/** `sum(amount)` becomes `sum_amount`. */
function describeNode(node: SqlNode): string {
  const parts: string[] = [];
  const collect = (value: unknown): void => {
    if (parts.length >= 3) return;
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') {
      const item = value as SqlNode;
      if (item.class === 'FUNCTION') {
        const name = item.function_name === 'count_star' ? 'rows' : item.function_name;
        if (/^\w+$/.test(name)) parts.push(name);
        collect(item.children);
      } else if (item.class === 'COLUMN_REF') parts.push(item.column_names.at(-1));
      else if (item.class === 'WINDOW') parts.push(item.function_name);
      else if (item.class !== 'SUBQUERY') {
        for (const [field, part] of Object.entries(item)) {
          if (!['value', 'literal', 'cast_type', 'type_expr'].includes(field)) collect(part);
        }
      }
    }
  };
  collect(node);
  const name = parts
    .join('_')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  return /^[\p{L}]/u.test(name) ? name : 'value';
}

export function convertSqlTree(statement: SqlNode, options: SqlConversionOptions): SqlConversion {
  const converter = new SqlConverter({
    ...options,
    columnsByTable: new Map(options.columnsByTable),
  });
  const steps = converter.convertQuery(statement);
  return {
    prql: [...converter.declarations, steps.join('\n')].join('\n\n'),
    rawParts: converter.rawParts,
    hasNewNames: converter.hasNewNames,
  };
}

/** Puts the SQL that DuckDB wrote into the places that wait for it. */
export function fillRawParts({ prql, rawParts }: SqlConversion, sql: string[]): string {
  return rawParts.reduceRight((text, { placeholder, references }, index) => {
    // Braces are references in PRQL, unless they are doubled.
    let part = sql[index].replaceAll('{', '{{').replaceAll('}', '}}');
    for (const [name, reference] of references) {
      part = part.replace(new RegExp(`"?\\b${name}\\b"?`, 'g'), () => `{${reference}}`);
    }
    return text.replace(placeholder, () => part.replaceAll('\\', '\\\\').replaceAll('"', '\\"'));
  }, prql);
}

const EMPTY_SELECT = {
  type: 'SELECT_NODE',
  modifiers: [],
  cte_map: { map: [] },
  select_list: [] as SqlNode[],
  from_table: { type: 'EMPTY', alias: '', sample: null } as SqlNode,
  where_clause: null,
  group_expressions: [],
  group_sets: [],
  aggregate_handling: 'STANDARD_HANDLING',
  having: null,
  sample: null,
  qualify: null,
};

const EMPTY_COLUMN = { class: 'COLUMN_REF', type: 'COLUMN_REF', query_location: 0 };

const EMPTY_STAR = {
  class: 'STAR',
  type: 'STAR',
  alias: '',
  relation_name: '',
  exclude_list: [],
  replace_list: [],
  columns: false,
  expr: null,
  qualified_exclude_list: [],
  rename_list: [],
};

/** A query of its own around an expression, as DuckDB only writes whole queries. */
export function wrapRawPart(node: SqlNode): SqlNode {
  const isQuery = node.type === 'SELECT_NODE';
  return {
    error: false,
    statements: [
      {
        node: isQuery ? node : { ...EMPTY_SELECT, select_list: [node] },
      },
    ],
  };
}

/** Removes what `wrapRawPart` added. */
export const unwrapRawSql = (node: SqlNode, sql: string): string =>
  node.type === 'SELECT_NODE' ? sql : sql.replace(/^SELECT\s+/, '');

/** Comments of the SQL, as they are not in the tree. */
export function getSqlComments(sql: string): string[] {
  const found: string[] = [];
  const pattern = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--([^\n]*)|\/\*([\s\S]*?)\*\//g;
  for (const [, line, block] of sql.matchAll(pattern)) {
    const text = line ?? block;
    if (text?.trim()) {
      found.push(
        ...text.split('\n').map((part) => `# ${part.replace(/^\s*\*?\s?/, '').trimEnd()}`),
      );
    }
  }
  return found;
}

const LONG_NUMBER = '@pondpilot-number:';

/**
 * Reads what `json_serialize_sql` returns. JavaScript rounds long numbers and
 * writes 1000.0 as 1000, so those stay text until `writeSqlTree`.
 */
export const readSqlTree = (json: string): SqlNode =>
  toKnownSqlTree(
    JSON.parse(
      json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (part) =>
        part.startsWith('"') || String(Number(part)) === part ? part : `"${LONG_NUMBER}${part}"`,
      ),
    ),
  );

export const writeSqlTree = (tree: SqlNode): string =>
  writeKnownSqlTree(tree).replace(/"@pondpilot-number:([^"]+)"/g, '$1');
