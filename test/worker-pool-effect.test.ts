import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { runSlidingPoolEffect, runWithLimitEffect } from '../src/core/worker-pool-effect.ts';

describe('runSlidingPoolEffect', () => {
  test('enforces the configured bound and accounts for every completed item', async () => {
    let active = 0;
    let maxActive = 0;
    const result = await Effect.runPromise(runSlidingPoolEffect({
      items: [0, 1, 2, 3, 4, 5],
      workers: 2,
      onItem: () => Effect.gen(function* () {
        active += 1;
        maxActive = Math.max(maxActive, active);
        yield* Effect.sleep('5 millis');
        active -= 1;
      }),
    }));
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(result).toMatchObject({ processed: 6, errored: 0, aborted: false });
  });

  test('maps ordinary item failure into a bounded failure record', async () => {
    const result = await Effect.runPromise(runSlidingPoolEffect({
      items: ['ok', 'bad', 'ok-2'],
      workers: 1,
      onItem: (item) => item === 'bad' ? Effect.fail(new Error('bad item')) : Effect.void,
    }));
    expect(result.processed).toBe(2);
    expect(result.errored).toBe(1);
    expect(result.failures[0]?.label).toBe('bad');
  });

  test('hard-aborts on a budget exhaustion error', async () => {
    await expect(Effect.runPromise(runSlidingPoolEffect({
      items: [0, 1, 2],
      workers: 1,
      onItem: (item) => item === 1 ? Effect.fail({ tag: 'BUDGET_EXHAUSTED' }) : Effect.void,
    }))).rejects.toMatchObject({ tag: 'BUDGET_EXHAUSTED' });
  });
});

describe('runWithLimitEffect', () => {
  test('preserves input order while settling individual failures', async () => {
    const result = await Effect.runPromise(runWithLimitEffect({
      items: [1, 2, 3],
      limit: 2,
      fn: (item) => item === 2 ? Effect.fail(new Error('two')) : Effect.succeed(item * 2),
    }));
    expect(result).toEqual([
      { ok: true, value: 2, idx: 0 },
      { ok: false, error: expect.anything(), idx: 1 },
      { ok: true, value: 6, idx: 2 },
    ]);
  });
});
