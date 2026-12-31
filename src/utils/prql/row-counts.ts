import { parsePrqlPipelines, PrqlStep, PrqlStepPosition } from './pipeline';

/** Steps that change columns or order, but never the number of rows. */
const SAME_ROWS = new Set(['derive', 'select', 'sort', 'window']);

/** Raw SQL can do anything, for example `unnest` a list. */
const hasRawSql = (text: string) => /\bs["']/.test(text);

export type PrqlCountedStep = {
  position: PrqlStepPosition;
  step: PrqlStep;
  /** The rows have to be counted again. Otherwise it has as many as the step before. */
  changesRows: boolean;
};

export function getCountedSteps(source: string): PrqlCountedStep[] {
  return parsePrqlPipelines(source).flatMap((pipeline) =>
    pipeline.steps.map((step, index) => ({
      position: { pipeline, index },
      step,
      changesRows:
        index === 0 || !SAME_ROWS.has(step.name) || hasRawSql(source.slice(step.start, step.end)),
    })),
  );
}

export type PrqlRowCountLabel = { text: string; isGrowing: boolean };

/** What to show next to a step, or null if there is nothing new to say. */
export function getRowCountLabel(
  { step, position }: PrqlCountedStep,
  count: number,
  previous: number | null,
): PrqlRowCountLabel | null {
  const rows = `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`;
  if (position.index === 0 || previous === null) return { text: rows, isGrowing: false };
  if (count === previous) return null;
  return {
    text: `${previous.toLocaleString('en-US')} → ${rows}`,
    // Usually a surprise: a key that is not unique repeats the rows.
    isGrowing: step.name === 'join' && count > previous,
  };
}
