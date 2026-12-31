import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import { explainCompilerError, PrqlFix } from '@utils/prql/fixes';
import { findSqlHabit } from '@utils/prql/habits';

import { bindings } from './bindings';

const apply = (source: string, { edits }: PrqlFix) =>
  [...edits]
    .sort((left, right) => right.start - left.start)
    .reduce(
      (text, { start, end, text: part }) => text.slice(0, start) + part + text.slice(end),
      source,
    );

const explain = (step: string) => {
  const source = `from orders\n${step}`;
  const result = compilePrqlSource(bindings, source);
  if (result.ok) throw new Error(`"${step}" compiles`);
  const problem = explainCompilerError(source, result.errors[0]);
  return { source, ...problem };
};

describe('SQL in PRQL', () => {
  // The real compiler refuses every first text and takes every second one.
  it.each([
    ['left join customers (==id)', 'join side:left customers (==id)'],
    ['LEFT OUTER JOIN customers c ON orders.id = c.id', 'join side:left c=customers (==id)'],
    ['inner join customers using (id, region)', 'join customers (==id && ==region)'],
    ['join customers c on orders.customer = c.id', 'join c=customers (orders.customer == c.id)'],
    [
      'left join customers c on c.id = customer and a = a',
      'join side:left c=customers (c.id == this.customer && ==a)',
    ],
    ['join customers on customer = customers.id', 'join customers (this.customer == customers.id)'],
    ['left join customers `my c` using (id)', 'join side:left `my c`=customers (==id)'],
    ['full join `my table` using (id)', 'join side:full `my table` (==id)'],
    ['union all old_orders', 'append old_orders'],
    ['select distinct region, year', 'select {region, year}\ngroup this (take 1)'],
    ['distinct', 'group this (take 1)'],
    ['select *, amount * 2 as double', 'derive {double = amount * 2}'],
    ['select amount * 2 as double, region', 'select {double = amount * 2, region}'],
    ['derive {`net total` = 1, "a as b" as c}', 'derive {`net total` = 1, c = "a as b"}'],
    ['offset 10', 'take 11..'],
    ['limit 5 offset 10', 'take 11..15'],
    ['group by region', 'group {region} (\n  aggregate {rows = count this}\n)'],
    [
      'derive size = case when amount > 100 and region = "a or b" then "big" else "small" end',
      'derive size = case [amount > 100 && region == "a or b" => "big", true => "small"]',
    ],
    ['aggregate {n = count(*)}', 'aggregate {n = count this}'],
    ['aggregate {n = count(distinct region)}', 'aggregate {n = count_distinct region}'],
    ['aggregate {n = avg(amount)}', 'aggregate {n = average amount}'],
    ['derive x = lower(region)', 'derive {x = text.lower region}'],
    ['derive {x = upper region}', 'derive {x = text.upper region}'],
    ['derive x = round(amount * 2, 1)', 'derive {x = math.round 1 (amount * 2)}'],
    ['derive x = coalesce(amount, 0)', 'derive x = (amount ?? 0)'],
    ['derive x = amount::int', 'derive x = (amount | as int)'],
    ['derive x = cast(amount as int) + 1', 'derive x = (amount | as int) + 1'],
    ['derive x = date_trunc("month", ordered)', `derive x = s"date_trunc('month', {ordered})"`],
    ['aggregate {m = median(amount)}', 'aggregate {m = s"median({amount})"}'],
    ['aggregate total = sum amount', 'aggregate {total = sum amount}'],
    ['filter region in ("a, b", "c")', 'filter (region | in ["a, b", "c"])'],
    ['filter amount > 1 && region not in ["a"]', 'filter amount > 1 && !(region | in ["a"])'],
    ['filter amount between 1 and 10', 'filter (amount | in 1..10)'],
    [
      'filter ordered between "2026-01-01" and "2026-02-01"',
      'filter (ordered | in @2026-01-01..@2026-02-01)',
    ],
    ['filter region like "%or%"', 'filter (region | text.contains "or")'],
    ["filter region not like 'no%'", 'filter !(region | text.starts_with "no")'],
    [
      'filter region like "%th" and amount = 1',
      'filter (region | text.ends_with "th") && amount == 1',
    ],
    ['filter region ilike "n_r%"', `filter s"{region} ILIKE 'n_r%'"`],
    ['where region is not null and not (amount = 1)', 'filter region != null && !(amount == 1)'],
    ['aggregate {x = coalesce(max(a), 0)}', 'aggregate {x = ((max(a)) ?? 0)}'],
    ['aggregate {x = coalesce(avg(a), 0)}', 'aggregate {x = ((average a) ?? 0)}'],
    ['aggregate {x = sum(a) / count(*)}', 'aggregate {x = (sum a) / (count this)}'],
    ['aggregate {n = sum(a) + 1, m = avg(b)}', 'aggregate {n = (sum a) + 1, m = average b}'],
    ['derive x = coalesce(a && b, false)', 'derive x = ((a && b) ?? false)'],
    ['select count(*)', 'aggregate {count this}'],
    ['select {count(*) as n, sum(a) as s}', 'aggregate {n = count this, s = sum(a)}'],
    ['filter region like "{x}_"', `filter s"{region} LIKE '{{x}}_'"`],
    ['derive x = concat(a, "{b}")', `derive x = s"concat({a}, '{{b}}')"`],
    [
      'derive x = regexp_matches(region, "^[0-9]{4}$")',
      `derive x = s"regexp_matches({region}, '^[0-9]{{4}}$')"`,
    ],
    [
      'derive x = date_trunc("month", to_timestamp(a))',
      `derive x = s"date_trunc('month', to_timestamp({a}))"`,
    ],
    ['order by a + b desc', 'sort {-(a + b)}'],
    ['select a as "My Col"', 'select `My Col` = a'],
    ['filter a between -5 and 5', 'filter (a | in (-5)..5)'],
    ['derive {x = a between 1 and 2, y = 3}', 'derive {x = (a | in 1..2), y = 3}'],
    ['derive {x = round(a, -1)}', 'derive {x = math.round (-1) a}'],
  ])('corrects %j', (step, corrected) => {
    const { source, fixes } = explain(step);
    expect(fixes.map((fix) => apply(source, fix))).toEqual([`from orders\n${corrected}`]);
    const result = compilePrqlSource(bindings, `from orders\n${corrected}`);
    expect(result.ok ? '' : result.errors[0].message).toBe('');
  });

  // The compiler refuses these, and any correction could mean something else.
  it.each([
    'filter a * b not between 1 and 5',
    'filter a + b in (1, 2)',
    'derive x = date_trunc("month", a + interval 1 month)',
    'derive x = list_filter(a, b is null)',
    'derive x = foo(@2026-01-01)',
    'derive x = foo(f"{a}", b)',
    'aggregate {n = count(distinct a, b)}',
    'group by 1',
    'having count(*) > 5',
    'select region, count(*)',
    'join customers on customer = id',
    'derive x = case when a then case when b then 1 end end',
  ])('offers nothing for %j', (step) => {
    expect(explain(step).fixes).toEqual([]);
  });

  it('knows the steps around it', () => {
    expect(findSqlHabit('offset 10', { previousStep: 'take' })?.text).toBeNull();
    expect(findSqlHabit('group by a', { nextStep: 'aggregate' })?.text).toBeNull();
    expect(findSqlHabit('derive x = twice(a)', { variables: ['twice'] })).toBeNull();
  });

  it('is fast for a long step', () => {
    const step = `filter ${Array.from({ length: 300 }, (_, i) => `a like "%${i}%"`).join(' and ')}`;
    const start = performance.now();
    explain(step);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it.each([
    ['filter', 'It is written as: filter condition.'],
    ['join customers', 'join side:inner table (condition)'],
    ['group {region}', 'group {columns} (steps)'],
    ['select *', 'has all columns without a select'],
    ['filter amount >', 'Something is missing at the end'],
    ['derive {x = (amount + )}', 'Something is missing in front of it'],
  ])('says what is wrong with %j', (step, message) => {
    const problem = explain(step);
    expect(problem.message).toContain(message);
    expect(problem.fixes).toEqual([]);
  });

  it('has nothing to say about PRQL', () => {
    for (const step of [
      'join side:left c=customers (==id)',
      'join customers (this.a == that.b)',
      'select {net = amount * 2, `a as b`, x = "case when like"}',
      'derive {x = (amount | as int), y = s"round({amount}, 2)"}',
      'group {region} (\n  sort {-amount}\n  take 1\n)',
      'filter (region | in ["a"]) && !(region | text.contains "not in (1)")',
      'aggregate {n = count this, s = sum amount}',
      'derive x = case [a > 1 => 2, true => 3]',
      'aggregate {n = count(this), f = first(a), s = sum(a)}',
      'take(1)',
      'filter region != null # is not null',
    ]) {
      expect([step, findSqlHabit(step)]).toEqual([step, null]);
      const result = compilePrqlSource(bindings, `from orders\n${step}`);
      expect([step, result.ok]).toEqual([step, true]);
    }
  });
});
