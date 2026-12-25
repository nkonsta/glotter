import { describe, expect, it } from 'vitest';
import { chunkArray, mapWithConcurrency } from './batch';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('mapWithConcurrency', () => {
  it('keeps the order of the items and never exceeds the limit', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 1, 4, 1, 3], 2, async (ms, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await tick(ms);
      active -= 1;
      return index;
    });

    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('rejects with the first failure and starts no further tasks', async () => {
    const started: number[] = [];
    await expect(mapWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      await tick(1);
      if (item === 0) throw new Error('boom');
      await tick(5);
    })).rejects.toThrow('boom');

    await tick(10);
    expect(started).toEqual([0, 1]);
  });

  it.each([0, -1, NaN])('rejects a limit of %s instead of skipping the work', async (limit) => {
    await expect(mapWithConcurrency([1], limit, async () => 1)).rejects.toThrow(RangeError);
  });

  it('returns an empty list for no items', async () => {
    await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });
});

describe('chunkArray', () => {
  it('splits items into chunks of at most the given size', () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([], 2)).toEqual([]);
  });
});
