import { describe, expect, test } from 'bun:test';
import { Effect, Ref } from 'effect';

import { withRetryEffect } from '../src/core/retry-effect.ts';
import { renewLeaseWithBackoffEffect } from '../src/core/minions/rate-leases-effect.ts';
import { runSlidingPoolEffect, runWithLimitEffect } from '../src/core/worker-pool-effect.ts';

describe('Effect-native minion concurrency', () => {
  test('bounds active work and waits for every child fiber', async () => {
    const observed = await Effect.runPromise(Effect.gen(function*() {
      const active = yield* Ref.make(0);
      const maximum = yield* Ref.make(0);
      const result = yield* runSlidingPoolEffect({
        items: Array.from({ length: 40 }, (_, index) => index),
        workers: 5,
        onItem: () => Ref.updateAndGet(active, (value) => value + 1).pipe(
          Effect.tap((now) => Ref.update(maximum, (seen) => Math.max(seen, now))),
          Effect.andThen(Effect.sleep(1)),
          Effect.ensuring(Ref.update(active, (value) => value - 1)),
        ),
      });
      return { result, maximum: yield* Ref.get(maximum), active: yield* Ref.get(active) };
    }));

    expect(observed.result).toMatchObject({ processed: 40, errored: 0, aborted: false });
    expect(observed.maximum).toBeLessThanOrEqual(5);
    expect(observed.active).toBe(0);
  });

  test('captures settled results in input order', async () => {
    const settled = await Effect.runPromise(runWithLimitEffect({
      items: [0, 1, 2, 3],
      limit: 2,
      fn: (item) => item === 2 ? Effect.fail(new Error('expected')) : Effect.succeed(item * 2),
    }));

    expect(settled.map((entry) => entry.idx)).toEqual([0, 1, 2, 3]);
    expect(settled[2]).toMatchObject({ ok: false, idx: 2 });
  });

  test('retries retryable failures with interruptible Effect sleep', async () => {
    const attempts = { value: 0 };
    const value = await Effect.runPromise(withRetryEffect(
      Effect.suspend(() => {
        attempts.value += 1;
        return attempts.value < 3
          ? Effect.fail(Object.assign(new Error('transient'), { code: '08006' }))
          : Effect.succeed('recovered');
      }),
      { maxRetries: 3, delayMs: 1, delayMaxMs: 1 },
    ));

    expect(value).toBe('recovered');
    expect(attempts.value).toBe(3);
  });

  test('retries a renewable lease loss only for classified connection failures', async () => {
    let calls = 0;
    const engine = {
      executeRaw: async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('connection ended'), { code: '08006' });
        return [{ id: 1 }];
      },
    };

    expect(await Effect.runPromise(
      renewLeaseWithBackoffEffect(engine as never, 1, 1),
    )).toBe(true);
    expect(calls).toBe(3);
  });
});
