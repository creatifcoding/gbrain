import { describe, expect, test } from 'bun:test';
import { Effect, Scope } from 'effect';

import { makeBudgetTrackerLayer } from '../../src/core/budget/budget-tracker.ts';
import { retrofitWrap } from '../../src/core/progressive-batch/retrofit-wrap.ts';

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(effect.pipe(Effect.scoped));
const budget = makeBudgetTrackerLayer({ label: 'retrofit-test', maxCostUsd: 10 });

describe('retrofitWrap', () => {
  test('preserves no-ramp wrapping through the Effect boundary', async () => {
    const result = await run(retrofitWrap({
      label: 'unit', items: [1, 2, 3],
      runner: (items) => Effect.succeed({ succeeded: items.length, failed: 0, costUsd: 0 }),
    }).pipe(Effect.provide(budget)));
    expect(result.abortedAt).toBeUndefined();
    expect(result.itemsProcessed).toBe(3);
  });

  test('surfaces failed runner work as a progressive abort', async () => {
    const result = await run(retrofitWrap({
      label: 'failure', items: [1, 2, 3],
      runner: () => Effect.succeed({ succeeded: 0, failed: 3, costUsd: 0 }),
    }).pipe(Effect.provide(budget)));
    expect(result.abortedAt?.verdict).toBe('abort_error_rate');
  });
});
