/** Everything that the editor explains. A test compiles every example. */

export type PrqlReferenceEntry = {
  name: string;
  kind: 'transform' | 'function';
  /** With the parameters in the order in which they are written. */
  signature: string;
  description: string;
  /** Comes behind `from orders`, unless it starts with `from`. */
  example: string;
};

type Row = [signature: string, description: string, example: string];

const TRANSFORMS: Row[] = [
  ['from table', 'Starts a query with a table, a file or a name from let.', 'from `sales.csv`'],
  [
    'select {columns}',
    'Keeps only these columns. With ! it removes them.',
    'select {region, net = amount * 0.8}',
  ],
  ['derive {name = value}', 'Adds columns.', 'derive {net = amount * 0.8}'],
  [
    'filter condition',
    'Keeps the rows for which the condition is true.',
    'filter amount > 100 && region == "north"',
  ],
  [
    'sort {columns}',
    'Orders the rows. A minus sorts in descending order.',
    'sort {-amount, region}',
  ],
  ['take rows', 'Keeps the first rows, or a range of them.', 'take 10..20'],
  [
    'group {columns} (steps)',
    'Runs the steps for each group. Mostly used with aggregate.',
    'group {region} (\n  aggregate {total = sum amount}\n)',
  ],
  [
    'aggregate {name = function column}',
    'Turns all rows into one. In a group, into one for each group.',
    'aggregate {total = sum amount, orders = count this}',
  ],
  [
    'join side:inner table (condition)',
    'Adds the columns of another table. The side can be inner, left, right or full.',
    'join side:left c=customers (==customer_id)',
  ],
  [
    'window rolling:rows (steps)',
    'Runs functions over the rows around each row.',
    'sort ordered\nwindow rolling:7 (\n  derive {weekly = average amount}\n)',
  ],
  ['append table', 'Adds the rows of another table with the same columns.', 'append old_orders'],
  [
    'loop (steps)',
    'Repeats steps on their own result until no rows are left.',
    'loop (filter amount > 10 | select {amount = amount / 2})',
  ],
];

const FUNCTIONS: Row[] = [
  ['sum column', 'Adds up the values.', 'aggregate {total = sum amount}'],
  ['average column', 'The mean of the values.', 'aggregate {mean = average amount}'],
  ['count this', 'The number of rows.', 'aggregate {rows = count this}'],
  [
    'count_distinct column',
    'The number of different values.',
    'aggregate {customers = count_distinct customer_id}',
  ],
  ['min column', 'The smallest value.', 'aggregate {first_day = min ordered}'],
  ['max column', 'The largest value.', 'aggregate {last_day = max ordered}'],
  ['stddev column', 'The standard deviation.', 'aggregate {spread = stddev amount}'],
  [
    'any condition',
    'Whether the condition is true for any row.',
    'aggregate {has_big = any (amount > 100)}',
  ],
  [
    'all condition',
    'Whether the condition is true for all rows.',
    'aggregate {only_big = all (amount > 100)}',
  ],
  [
    'concat_array column',
    'Joins the texts of all rows.',
    'aggregate {regions = concat_array region}',
  ],
  [
    'lag rows column',
    'The value some rows before. Needs an order.',
    'sort ordered\nderive {previous = lag 1 amount}',
  ],
  [
    'lead rows column',
    'The value some rows after. Needs an order.',
    'sort ordered\nderive {next = lead 1 amount}',
  ],
  ['first column', 'The value of the first row.', 'sort ordered\nderive {start = first amount}'],
  ['last column', 'The value of the last row.', 'sort ordered\nderive {newest = last amount}'],
  [
    'rank column',
    'The position in the order. Equal rows share one and leave a gap.',
    'sort {-amount}\nderive {place = rank amount}',
  ],
  [
    'rank_dense column',
    'The position in the order, without gaps.',
    'sort {-amount}\nderive {place = rank_dense amount}',
  ],
  ['row_number this', 'Numbers the rows.', 'sort ordered\nderive {number = row_number this}'],
  [
    'value | as type',
    'Converts to another type, such as int, float, text or date.',
    'derive {whole = (amount | as int)}',
  ],
  [
    'value | in range',
    'Whether the value is in a range or a list.',
    'filter (amount | in 10..100)',
  ],
  [
    'case [condition => value]',
    'The value of the first condition that is true.',
    'derive {size = case [amount > 100 => "big", true => "small"]}',
  ],
  ['math.abs column', 'The value without its sign.', 'derive {x = math.abs amount}'],
  ['math.floor column', 'Rounds down.', 'derive {x = math.floor amount}'],
  ['math.ceil column', 'Rounds up.', 'derive {x = math.ceil amount}'],
  [
    'math.round digits column',
    'Rounds to a number of decimals.',
    'derive {x = math.round 2 amount}',
  ],
  ['math.sqrt column', 'The square root.', 'derive {x = math.sqrt amount}'],
  ['math.pow exponent column', 'Raises the value to a power.', 'derive {x = math.pow 2 amount}'],
  ['math.ln column', 'The natural logarithm.', 'derive {x = math.ln amount}'],
  ['math.log10 column', 'The logarithm to base 10.', 'derive {x = math.log10 amount}'],
  ['math.log base column', 'The logarithm to any base.', 'derive {x = math.log 2 amount}'],
  ['math.exp column', 'e raised to the value.', 'derive {x = math.exp amount}'],
  ['text.lower column', 'In lower case.', 'derive {x = text.lower region}'],
  ['text.upper column', 'In upper case.', 'derive {x = text.upper region}'],
  ['text.trim column', 'Without spaces at both ends.', 'derive {x = text.trim region}'],
  ['text.ltrim column', 'Without spaces at the start.', 'derive {x = text.ltrim region}'],
  ['text.rtrim column', 'Without spaces at the end.', 'derive {x = text.rtrim region}'],
  ['text.length column', 'The number of characters.', 'derive {x = text.length region}'],
  [
    'text.extract offset length column',
    'A part of the text. The first character is 1.',
    'derive {x = text.extract 1 3 region}',
  ],
  [
    'text.replace old new column',
    'Replaces a part of the text everywhere.',
    'derive {x = text.replace "north" "N" region}',
  ],
  [
    'text.starts_with text column',
    'Whether it starts with the text.',
    'filter (region | text.starts_with "n")',
  ],
  [
    'text.contains text column',
    'Whether it contains the text.',
    'filter (region | text.contains "or")',
  ],
  [
    'text.ends_with text column',
    'Whether it ends with the text.',
    'filter (region | text.ends_with "th")',
  ],
  [
    'date.to_text format column',
    'Writes a date in a format, such as %Y-%m-%d.',
    'derive {month = (ordered | date.to_text "%Y-%m")}',
  ],
  [
    'date.trunc unit column',
    'The start of the day, week, month or year.',
    'derive {month = date.trunc "month" ordered}',
  ],
  [
    'date.diff unit start end',
    'The time between two dates in day, month or year.',
    'derive {age = date.diff day ordered @2026-12-31}',
  ],
  ['date.now', 'The current date and time.', 'filter ordered < date.now'],
];

const getName = (signature: string) =>
  /(?:^|\| )([a-z_][\w.]*)/.exec(signature.replace(/^value \| /, ''))![1];

const toEntry =
  (kind: PrqlReferenceEntry['kind']) =>
  ([signature, description, example]: Row): PrqlReferenceEntry => ({
    name: getName(signature),
    kind,
    signature,
    description,
    example,
  });

export const PRQL_REFERENCE = new Map<string, PrqlReferenceEntry>(
  [...TRANSFORMS.map(toEntry('transform')), ...FUNCTIONS.map(toEntry('function'))].map((entry) => [
    entry.name,
    entry,
  ]),
);

/** In Markdown. */
export const describePrqlEntry = ({
  signature,
  description,
  example,
}: PrqlReferenceEntry): string =>
  [`\`\`\`prql\n${signature}\n\`\`\``, description, `\`\`\`prql\n${example}\n\`\`\``].join('\n\n');

/** The function in front of the cursor, and which of its parameters comes next. */
export function findPrqlCall(
  beforeCursor: string,
): { entry: PrqlReferenceEntry; parameter: number } | null {
  // The current expression starts behind the last bracket, comma, pipe or `=`.
  const expression = /(?:^|[([{,|=])\s*([^([{,|=]*)$/.exec(beforeCursor)?.[1] ?? '';
  const words = expression.match(/"[^"]*"?|`[^`]*`?|[^\s"`]+/g) ?? [];
  const entry = PRQL_REFERENCE.get(words[0] ?? '');
  if (!entry || entry.kind !== 'function' || entry.signature.includes('|')) return null;
  const isTypingWord = !/\s$/.test(expression);
  const parameter = words.length - (isTypingWord ? 2 : 1);
  const count = entry.signature.split(' ').length - 1;
  return parameter >= 0 && parameter < count ? { entry, parameter } : null;
}
