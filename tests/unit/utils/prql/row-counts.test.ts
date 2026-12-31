import { describe, expect, it } from '@jest/globals';
import { getCountedSteps, getRowCountLabel } from '@utils/prql/row-counts';

describe('PRQL row counts', () => {
  const source =
    'from orders\nderive {a = 1}\nfilter a > 1\njoin c=customers (==id)\nsort a\nderive {b = s"unnest(c)"}';
  const steps = getCountedSteps(source);

  it('counts only behind steps that can change the number of rows', () => {
    expect(steps.filter((step) => step.changesRows).map((step) => step.step.name)).toEqual([
      'from',
      'filter',
      'join',
      'derive',
    ]);
  });

  it('says how the number changes', () => {
    expect(getRowCountLabel(steps[0], 1204, null)).toEqual({
      text: '1,204 rows',
      isGrowing: false,
    });
    expect(getRowCountLabel(steps[2], 1, 1204)?.text).toBe('1,204 → 1 row');
    expect(getRowCountLabel(steps[2], 1204, 1204)).toBeNull();
    expect(getRowCountLabel(steps[3], 3612, 1204)).toEqual({
      text: '1,204 → 3,612 rows',
      isGrowing: true,
    });
  });
});
